// Tier-B FileMaker script step encoders (Wave 3A), plugged into src/native/design-script.ts.
//
// Every encoder here inverts vendor/fmp12-reader/src/script-params.ts (decodeStepParams) and writes the same
// 28-byte step record + [17, 5, S, 5, inst] parameter subtree layout the Tier-A encoder uses:
//   rec 6..   first reference [size][length][path int] (script, layout, menu set, privilege set, base table)
//   rec 6/12  field target (table occurrence + field), rec 19 repetition
//   rec 22-23 choice; rec 25 bit 0x02 on (bit 0x01 always set on toggles), bit 0x08 lock
//   rec 26    0x40 has calculation, 0x01/0x02/0x10 step options; rec 27 0x80 no dialog, 0x01 field target,
//             0x04 text slot / variable target
//   slots     [inst, 00 nn] (slot 128 + nn): calculation at child 5 (buildCalcNodeEdits, so > 228-byte formulas use
//             the same segment / long-node storage locally and over remote FMS), text at key 1, path lists at key 130
//
// Evidence levels (EVIDENCE below, reported per step):
//   fixture   the encoder reproduces a FileMaker-written step found in fixtures/ (Flicks, Charts)
//   reader    the layout is decoded by script-params.ts (verified there against DDRs / samples)
//   inferred  the layout follows a convention the reader documents for sibling steps (dialog-order choices, the
//             one-calculation-at-128 pattern, toggles at byte 25), but no file in this repo shows the step
//   simple    no options: only the step id is written
// Options whose binary home is not established (custom value-list sort order, Replace with serial numbers,
// "Open hidden", "Automatically open", Save as PDF/Excel record ranges, Keep records in sorted order, embedding
// options, ...) are refused with `unsupported-script-step-option-encoding` rather than guessed.

import { SCRIPT_STEP_NAMES, scriptStepId, scriptStepName } from '../../vendor/fmp12-reader/src/script-steps.ts';
import { encodeToRef, type CatalogEdit } from './catalog-chunks.ts';
import { u32be, type DesignPlanningContext, type IdOrHandle } from './design-write.ts';
import { encodeSerialKey, encodeText } from './encode.ts';

// ---------------------------------------------------------------------------------------------------------------
// Public step shapes
// ---------------------------------------------------------------------------------------------------------------

interface B {
  readonly disabled?: boolean;
}
type FieldTarget = { readonly occurrenceId: IdOrHandle; readonly fieldId: IdOrHandle };
type OptField = { readonly occurrenceId?: IdOrHandle; readonly fieldId?: IdOrHandle };
/** Result target: a variable ($name / $$name) or a field. */
type ResultTarget = { readonly targetVariable?: string; readonly target?: FieldTarget };
/**
 * A FileMaker file path list entry, as typed in the "Specify File" dialog: `$variable`, `file:name.ext`,
 * `filemac:name.ext`, `image:name.png`, ... Stored as text (not a calculation). Folder components (`/`) need
 * SCSU windows the writer does not emit yet and are refused.
 */
type PathOpt = { readonly path?: string | readonly string[]; /** alias of path */ readonly pathFormula?: string };
type Toggle<T extends string> = B & { readonly type: T; readonly on: boolean };

export type SortOrder = 'asc' | 'desc' | 'valueList';

export type TierBScriptStepSpec =
  // Records & data
  | (B & {
      readonly type: 'sort_records';
      readonly noDialog?: boolean;
      readonly keepInSortedOrder?: boolean;
      readonly fields?: readonly (FieldTarget & { readonly order?: SortOrder; readonly valueListId?: IdOrHandle })[];
    })
  | (B & OptField & { readonly type: 'sort_records_by_field'; readonly order?: SortOrder })
  | (B & FieldTarget & {
      readonly type: 'replace_field_contents';
      readonly mode: 'current' | 'serial' | 'calculation';
      readonly calculationFormula?: string;
      readonly noDialog?: boolean;
    })
  | (B & FieldTarget & { readonly type: 'relookup_field_contents'; readonly noDialog?: boolean })
  | (B & FieldTarget & { readonly type: 'set_next_serial_value'; readonly valueFormula: string })
  | (B & { readonly type: 'truncate_table'; readonly tableId?: IdOrHandle; readonly occurrenceId?: IdOrHandle; readonly noDialog?: boolean })
  // Transactions
  | (B & { readonly type: 'open_transaction'; readonly skipValidation?: boolean; readonly skipEssLock?: boolean; readonly skipAutoEnter?: boolean })
  | (B & { readonly type: 'revert_transaction'; readonly conditionFormula?: string; readonly errorCodeFormula?: string; readonly errorMessageFormula?: string })
  | Toggle<'set_revert_transaction_on_error'>
  // Find & selection
  | (B & { readonly type: 'perform_quick_find'; readonly searchFormula: string })
  | (B & OptField & { readonly type: 'find_matching_records'; readonly mode?: 'replace' | 'constrain' | 'extend' })
  | (B & { readonly type: 'perform_find_replace'; readonly noDialog?: boolean })
  | (B & OptField & { readonly type: 'set_selection'; readonly startFormula?: string; readonly endFormula?: string })
  // Data API, SQL, web
  | (B & ResultTarget & { readonly type: 'execute_data_api'; readonly requestFormula: string; readonly select?: boolean })
  | (B & { readonly type: 'execute_sql'; readonly dataSourceId?: IdOrHandle; readonly sqlFormula: string; readonly noDialog?: boolean })
  | (B & { readonly type: 'open_url'; readonly urlFormula: string; readonly noDialog?: boolean })
  | (B & {
      readonly type: 'set_web_viewer';
      readonly objectNameFormula: string;
      readonly action: 'reset' | 'reload' | 'goBack' | 'goForward' | 'setUrl';
      readonly urlFormula?: string;
    })
  | (B & { readonly type: 'perform_javascript_in_web_viewer'; readonly objectNameFormula: string; readonly functionNameFormula: string; readonly parameters?: readonly string[] })
  // Files, export, PDF, Excel, data files
  | (B & PathOpt & { readonly type: 'save_records_as_pdf'; readonly append?: boolean; readonly noDialog?: boolean; readonly openAfter?: boolean; readonly createFolders?: boolean; readonly records?: 'foundSet' | 'current' | 'blank' })
  | (B & PathOpt & { readonly type: 'save_records_as_excel'; readonly noDialog?: boolean; readonly openAfter?: boolean; readonly createFolders?: boolean; readonly records?: 'foundSet' | 'current' })
  | (B & PathOpt & OptField & { readonly type: 'export_field_contents'; readonly openAfter?: boolean; readonly createFolders?: boolean })
  | (B & PathOpt & { readonly type: 'save_a_copy_as'; readonly mode?: 'copy' | 'compacted' | 'clone' | 'selfContained'; readonly createFolders?: boolean })
  | (B & PathOpt & { readonly type: 'save_a_copy_as_xml'; readonly createFolders?: boolean })
  | (B & PathOpt & { readonly type: 'open_file'; readonly dataSourceId?: IdOrHandle; readonly hidden?: boolean })
  | (B & { readonly type: 'close_file'; readonly dataSourceId?: IdOrHandle; readonly current?: boolean })
  | (B & { readonly type: 'get_folder_path'; readonly targetVariable: string; readonly titleFormula?: string; readonly defaultLocationFormula?: string })
  | (B & PathOpt & ResultTarget & { readonly type: 'get_file_exists' | 'get_file_size' | 'open_data_file' })
  | (B & PathOpt & { readonly type: 'create_data_file'; readonly createFolders?: boolean })
  | (B & PathOpt & { readonly type: 'delete_file' })
  | (B & PathOpt & { readonly type: 'rename_file'; readonly newNameFormula: string })
  | (B & {
      readonly type: 'write_to_data_file';
      readonly fileIdFormula: string;
      readonly dataVariable?: string;
      readonly dataField?: FieldTarget;
      /** alias of dataVariable when it is a plain $variable name (Write to Data File reads a field or variable) */
      readonly dataFormula?: string;
      readonly utf8?: boolean;
      readonly appendLineFeed?: boolean;
    })
  | (B & ResultTarget & { readonly type: 'read_from_data_file'; readonly fileIdFormula: string; readonly amountFormula?: string; readonly readAs?: 'utf8' | 'utf16' | 'bytes' })
  | (B & ResultTarget & { readonly type: 'get_data_file_position'; readonly fileIdFormula: string })
  | (B & { readonly type: 'set_data_file_position'; readonly fileIdFormula: string; readonly positionFormula: string })
  | (B & { readonly type: 'close_data_file'; readonly fileIdFormula: string })
  // Insert & editing
  | (B & OptField & { readonly type: 'insert_text'; readonly text: string; readonly select?: boolean })
  | (B & OptField & { readonly type: 'insert_calculated_result'; readonly valueFormula: string; readonly select?: boolean })
  | (B & OptField & { readonly type: 'insert_current_date' | 'insert_current_time' | 'insert_current_user_name' | 'insert_from_index' | 'insert_from_last_visited'; readonly select?: boolean })
  | (B & OptField & PathOpt & { readonly type: 'insert_file' })
  | (B & OptField & { readonly type: 'insert_picture' | 'insert_pdf' })
  | (B & { readonly type: 'undo_redo'; readonly mode?: 'undo' | 'redo' | 'toggle' })
  | (B & OptField & { readonly type: 'cut' | 'copy' | 'paste' | 'clear'; readonly select?: boolean })
  // Windows, UI, menus, printing
  | (B & {
      readonly type: 'move_resize_window';
      readonly current?: boolean;
      readonly nameFormula?: string;
      readonly heightFormula?: string;
      readonly widthFormula?: string;
      readonly topFormula?: string;
      readonly leftFormula?: string;
    })
  | (B & { readonly type: 'arrange_all_windows'; readonly mode?: 'tileHorizontally' | 'tileVertically' | 'cascade' | 'bringAllToFront' })
  | (B & { readonly type: 'scroll_window'; readonly mode: 'home' | 'end' | 'pageUp' | 'pageDown' | 'toSelection' })
  | (B & { readonly type: 'view_as'; readonly mode: 'form' | 'list' | 'table' | 'cycle' })
  | (B & { readonly type: 'show_hide_toolbars' | 'show_hide_menubar' | 'show_hide_text_ruler'; readonly mode: 'show' | 'hide' | 'toggle'; readonly lock?: boolean })
  | Toggle<'allow_formatting_bar'>
  | (B & { readonly type: 'set_zoom_level'; readonly level?: number | 'in' | 'out'; readonly levelFormula?: string; readonly lock?: boolean })
  | Toggle<'set_layout_object_animation'>
  | (B & { readonly type: 'install_menu_set'; readonly menuSetId: IdOrHandle; readonly useAsDefault?: boolean })
  | (B & { readonly type: 'install_ontimer_script'; readonly scriptId?: IdOrHandle; readonly parameterFormula?: string; readonly intervalFormula?: string })
  | (B & { readonly type: 'print_setup' | 'print'; readonly noDialog?: boolean })
  | (B & {
      readonly type: 'send_mail';
      readonly toFormula?: string;
      readonly ccFormula?: string;
      readonly bccFormula?: string;
      readonly subjectFormula?: string;
      readonly messageFormula?: string;
      readonly noDialog?: boolean;
    })
  | (B & { readonly type: 'set_error_logging'; readonly on: boolean; readonly customDebugInfoFormula?: string })
  | (B & { readonly type: 'set_session_identifier'; readonly identifierFormula: string })
  | (B & {
      readonly type: 'perform_script_on_server_with_callback';
      readonly scriptId?: IdOrHandle;
      readonly scriptNameFormula?: string;
      readonly parameterFormula?: string;
      readonly callbackScriptId?: IdOrHandle;
    })
  // Accounts
  | (B & { readonly type: 'add_account'; readonly accountNameFormula: string; readonly passwordFormula: string; readonly privilegeSetId: IdOrHandle; readonly expirePassword?: boolean })
  | (B & { readonly type: 'delete_account'; readonly accountNameFormula: string; readonly noDialog?: boolean })
  | (B & { readonly type: 'reset_account_password'; readonly accountNameFormula: string; readonly passwordFormula: string; readonly expirePassword?: boolean })
  | (B & { readonly type: 'enable_account'; readonly accountNameFormula: string; readonly activate: boolean })
  | (B & { readonly type: 're_login'; readonly accountNameFormula?: string; readonly passwordFormula?: string; readonly noDialog?: boolean })
  | (B & { readonly type: 'change_password'; readonly oldPasswordFormula?: string; readonly newPasswordFormula?: string; readonly noDialog?: boolean })
  // AI & misc
  | (B & { readonly type: 'configure_ai_account'; readonly accountNameFormula: string; readonly endpointFormula?: string; readonly apiKeyFormula?: string })
  | (B & ResultTarget & { readonly type: 'insert_embedding'; readonly accountNameFormula: string; readonly modelFormula: string; readonly inputFormula: string })
  | (B & FieldTarget & {
      readonly type: 'insert_embedding_in_found_set';
      readonly accountNameFormula: string;
      readonly modelFormula: string;
      readonly sourceField: FieldTarget;
      readonly replaceTarget?: boolean;
      readonly continueOnError?: boolean;
      readonly showSummary?: boolean;
    })
  | Toggle<'set_ai_call_logging'>
  | (B & FieldTarget & {
      readonly type: 'perform_semantic_find';
      readonly accountNameFormula: string;
      readonly modelFormula?: string;
      readonly queryBy?: 'naturalLanguage' | 'vectorData';
      readonly inputFormula?: string;
      readonly vectorFormula?: string;
      readonly recordSet?: 'allRecords' | 'currentFoundSet';
      readonly returnCountFormula?: string;
      readonly condition?: 'greaterThan' | 'lessThan' | 'equalTo' | 'greaterThanOrEqualTo' | 'lessThanOrEqualTo';
      readonly thresholdFormula?: string;
    })
  | (B & ResultTarget & {
      readonly type: 'perform_rag_action';
      readonly ragAccountNameFormula: string;
      readonly spaceIdFormula?: string;
      readonly action: 'addData' | 'sendPrompt' | 'removeData';
      readonly dataSource?: 'fromText' | 'fromFile' | 'fromFileAsync' | 'fromContainer' | 'fromContainerAsync';
      readonly tokensPerChunkFormula?: string;
    })
  | (B & ResultTarget & {
      readonly type: 'generate_response_from_model';
      readonly accountNameFormula: string;
      readonly modelFormula: string;
      readonly promptFormula: string;
      readonly instructionsFormula?: string;
      readonly messagesVariable?: string;
      readonly historyVariable?: string;
      readonly historyCountFormula?: string;
      readonly historyRepetitionFormula?: string;
    })
  | (B & ResultTarget & {
      readonly type: 'perform_find_by_natural_language';
      readonly accountNameFormula: string;
      readonly modelFormula: string;
      readonly promptFormula: string;
      readonly parametersFormula?: string;
      readonly templateNameFormula?: string;
    })
  | (B & { readonly type: 'configure_prompt_template'; readonly templateNameFormula: string; readonly sqlPromptFormula?: string; readonly naturalLanguagePromptFormula?: string; readonly requestType?: 'sqlQuery' })
  | (B & { readonly type: 'send_event' | 'perform_applescript' | 'speak'; readonly textFormula: string })
  // Remaining FileMaker Pro 21/22 steps (full 216/216 step catalog parity)
  | (B & PathOpt & { readonly type: 'import_records' | 'export_records'; readonly noDialog?: boolean; readonly format?: string; readonly createFolders?: boolean })
  | (B & PathOpt & { readonly type: 'save_records_as_snapshot_link' | 'save_a_copy_as_add_on_package' | 'convert_file' | 'save_records_as_jsonl' | 'create_pdf'; readonly noDialog?: boolean; readonly createFolders?: boolean })
  | (B & PathOpt & { readonly type: 'print_pdf' | 'append_pdf' | 'open_pdf'; readonly noDialog?: boolean })
  | (B & OptField & PathOpt & { readonly type: 'install_plug_in_file' | 'insert_audio_video' })
  | (B & OptField & { readonly type: 'insert_from_device'; readonly source?: 'music' | 'photoLibrary' | 'camera' | 'videoCamera' | 'microphone' | 'barcode' | 'signature' })
  | (B & { readonly type: 'set_multi_user'; readonly mode?: 'on' | 'onHidden' | 'off' })
  | (B & { readonly type: 'enable_touch_keyboard'; readonly mode?: 'on' | 'off' | 'toggle' })
  | (B & { readonly type: 'send_dde_execute'; readonly serviceFormula?: string; readonly topicFormula?: string; readonly commandsFormula?: string })
  | (B & { readonly type: 'dial_phone'; readonly noDialog?: boolean; readonly numberFormula?: string })
  | (B & OptField & { readonly type: 'avplayer_play'; readonly urlFormula?: string; readonly presentation?: 'fullScreen' | 'embedded' | 'audioOnly' })
  | (B & { readonly type: 'avplayer_set_playback_state'; readonly state?: 'stopped' | 'playing' | 'paused' })
  | (B & { readonly type: 'avplayer_set_options'; readonly presentation?: 'fullScreen' | 'embedded' | 'audioOnly'; readonly positionFormula?: string; readonly startOffsetFormula?: string; readonly endOffsetFormula?: string })
  | (B & { readonly type: 'configure_region_monitor_script'; readonly monitor?: 'iBeacon' | 'geofence'; readonly nameFormula?: string; readonly scriptId?: IdOrHandle; readonly parameterFormula?: string })
  | (B & { readonly type: 'configure_local_notification'; readonly action?: 'queue' | 'clear'; readonly nameFormula?: string; readonly scriptId?: IdOrHandle; readonly titleFormula?: string; readonly bodyFormula?: string; readonly delayFormula?: string })
  | (B & { readonly type: 'configure_nfc_reading'; readonly action?: 'read' | 'cancel'; readonly scriptId?: IdOrHandle; readonly parameterFormula?: string; readonly timeoutFormula?: string })
  | (B & OptField & { readonly type: 'configure_machine_learning_model'; readonly operation?: 'vision' | 'general' | 'unload'; readonly nameFormula?: string })
  | (B & ResultTarget & { readonly type: 'fine_tune_model'; readonly accountNameFormula?: string; readonly baseModelFormula?: string; readonly trainingDataFormula?: string })
  | (B & ResultTarget & { readonly type: 'perform_sql_query_by_natural_language'; readonly accountNameFormula?: string; readonly modelFormula?: string; readonly promptFormula?: string; readonly tablesFormula?: string; readonly templateNameFormula?: string })
  | (B & { readonly type: 'configure_regression_model'; readonly operation?: 'train' | 'unload'; readonly nameFormula?: string })
  | (B & { readonly type: 'configure_rag_account'; readonly accountNameFormula?: string; readonly endpointFormula?: string; readonly apiKeyFormula?: string })
  | (B & ResultTarget & { readonly type: 'configure_persistent_data'; readonly action?: 'set' | 'get' | 'clear'; readonly keyFormula?: string; readonly valueFormula?: string })
  | (B & OptField & { readonly type: 'insert_image_caption' | 'insert_image_captions_in_found_set'; readonly accountNameFormula?: string; readonly modelFormula?: string; readonly promptFormula?: string; readonly inputOccurrenceId?: IdOrHandle; readonly inputFieldId?: IdOrHandle })
  // Catalog-driven simple steps and the escape hatch
  | (B & { readonly type: SimpleTierBType })
  | (B & {
      readonly type: 'raw_step';
      /** A FileMaker script step type id listed in vendor/fmp12-reader/src/script-steps.ts. */
      readonly stepId?: number;
      /** The step's FileMaker name (case-insensitive), e.g. "Open Manage Database". */
      readonly stepName?: string;
      readonly choice?: number;
      readonly noDialog?: boolean;
      readonly on?: boolean;
      /** Calculation slots (128..254) and their formulas. */
      readonly slots?: Readonly<Record<string, string>>;
      /** Text slots (128..254) and their text. */
      readonly textSlots?: Readonly<Record<string, string>>;
    });

// ---------------------------------------------------------------------------------------------------------------
// Kit supplied by design-script.ts (keeps this module free of a circular import)
// ---------------------------------------------------------------------------------------------------------------

export interface TierBKit {
  readonly ctx: DesignPlanningContext;
  readonly label: string;
  readonly rec: Buffer;
  /** Parameter instance path [17, 5, S, 5, inst]. */
  readonly inst: readonly Buffer[];
  readonly params: CatalogEdit[];
  /** Compiles `formula` into calculation slot `slot` (buildCalcNodeEdits) and sets rec[26] bit 0x40. */
  calc(slot: number, formula: string, what: string, occ?: number): void;
  /** Stores text at slot `slot` key 1. */
  text(slot: number, text: string, what: string): void;
  /** Writes the field target at rec 6 / 12 / 19; returns the occurrence id. */
  fieldTarget(occ: IdOrHandle, field: IdOrHandle, writable: boolean): number;
  /** Resolves a field reference without writing it: occurrence id and field id. */
  fieldIds(occ: IdOrHandle, field: IdOrHandle): { occId: number; fieldId: number };
  occurrence(ref: IdOrHandle): number;
  /** Resolves a script catalog item (not a folder). */
  script(ref: IdOrHandle): number;
  /** Writes [size][length][path int] at rec[at]. */
  writeRef(at: number, id: number): void;
}

// ---------------------------------------------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------------------------------------------

type Evidence = 'fixture' | 'reader' | 'inferred' | 'simple';

const snake = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

/** Zero-option steps available by their FileMaker name in snake_case (plus a few short aliases). */
const SIMPLE_IDS = [
  4, 5, 18, 19, 20, 24, 32, 38, 44, 50, 82, 88, 95, 98, 101, 102, 105, 106, 107, 108, 109, 112, 113, 114, 118, 129, 140, 149, 151, 156, 165, 172, 183, 206,
  209, 211, 228, 237, 245, 247,
] as const;
const SIMPLE_ALIASES: Record<string, number> = { copy_record: 101, copy_all_records: 98 };

const SIMPLE_BY_TYPE = new Map<string, number>();
for (const id of SIMPLE_IDS) SIMPLE_BY_TYPE.set(snake(scriptStepName(id)), id);
for (const [k, id] of Object.entries(SIMPLE_ALIASES)) if (SIMPLE_IDS.includes(id as (typeof SIMPLE_IDS)[number])) SIMPLE_BY_TYPE.set(k, id);

export type SimpleTierBType =
  | 'go_to_next_field' | 'go_to_previous_field' | 'check_selection' | 'check_record' | 'check_found_set' | 'modify_last_find'
  | 'open_help' | 'open_manage_database' | 'exit_application' | 'select_all' | 'new_file' | 'open_script_workspace' | 'recover_file'
  | 'copy_all_records_requests' | 'copy_all_records' | 'copy_record_request' | 'copy_record' | 'flush_cache_to_disk' | 'open_settings'
  | 'correct_word' | 'spelling_options' | 'select_dictionaries' | 'edit_user_dictionary' | 'open_manage_value_lists' | 'open_sharing'
  | 'open_file_options' | 'open_hosts' | 'open_find_replace' | 'open_manage_data_sources' | 'open_edit_saved_finds' | 'open_manage_layouts'
  | 'open_manage_containers' | 'open_manage_themes' | 'open_upload_to_host' | 'open_favorites' | 'commit_transaction' | 'set_dictionary'
  | 'trigger_claris_connect_flow' | 'go_to_list_of_records' | 'flush_web_viewer_cookies' | 'close_pdf' | 'cancel_pdf';

/** Structured Tier-B steps: type -> [FileMaker step id, evidence]. */
const STRUCTURED: Record<string, readonly [number, Evidence]> = {
  sort_records: [39, 'fixture'],
  sort_records_by_field: [154, 'reader'],
  replace_field_contents: [91, 'reader'],
  relookup_field_contents: [40, 'inferred'],
  set_next_serial_value: [116, 'reader'],
  truncate_table: [182, 'reader'],
  open_transaction: [205, 'reader'],
  revert_transaction: [207, 'inferred'],
  set_revert_transaction_on_error: [223, 'inferred'],
  perform_quick_find: [150, 'reader'],
  find_matching_records: [155, 'inferred'],
  perform_find_replace: [128, 'inferred'],
  set_selection: [130, 'reader'],
  execute_data_api: [203, 'inferred'],
  execute_sql: [117, 'reader'],
  open_url: [111, 'reader'],
  set_web_viewer: [146, 'fixture'],
  perform_javascript_in_web_viewer: [175, 'fixture'],
  save_records_as_pdf: [144, 'reader'],
  save_records_as_excel: [143, 'inferred'],
  export_field_contents: [132, 'reader'],
  save_a_copy_as: [37, 'reader'],
  save_a_copy_as_xml: [3, 'inferred'],
  open_file: [33, 'reader'],
  close_file: [34, 'reader'],
  get_folder_path: [181, 'inferred'],
  get_file_exists: [188, 'reader'],
  get_file_size: [189, 'reader'],
  create_data_file: [190, 'reader'],
  open_data_file: [191, 'reader'],
  write_to_data_file: [192, 'reader'],
  read_from_data_file: [193, 'reader'],
  get_data_file_position: [194, 'reader'],
  set_data_file_position: [195, 'reader'],
  close_data_file: [196, 'reader'],
  delete_file: [197, 'reader'],
  rename_file: [199, 'reader'],
  insert_text: [61, 'reader'],
  insert_calculated_result: [77, 'reader'],
  insert_current_date: [13, 'reader'],
  insert_current_time: [14, 'reader'],
  insert_current_user_name: [60, 'reader'],
  insert_from_index: [11, 'reader'],
  insert_from_last_visited: [12, 'reader'],
  insert_file: [131, 'reader'],
  insert_picture: [56, 'inferred'],
  insert_pdf: [158, 'inferred'],
  undo_redo: [45, 'reader'],
  cut: [46, 'reader'],
  copy: [47, 'reader'],
  paste: [48, 'reader'],
  clear: [49, 'reader'],
  move_resize_window: [119, 'reader'],
  arrange_all_windows: [120, 'inferred'],
  scroll_window: [81, 'reader'],
  view_as: [30, 'reader'],
  show_hide_toolbars: [29, 'reader'],
  show_hide_menubar: [166, 'reader'],
  show_hide_text_ruler: [92, 'inferred'],
  allow_formatting_bar: [115, 'inferred'],
  set_zoom_level: [97, 'reader'],
  set_layout_object_animation: [168, 'inferred'],
  install_menu_set: [142, 'reader'],
  install_ontimer_script: [148, 'reader'],
  print_setup: [42, 'inferred'],
  print: [43, 'inferred'],
  send_mail: [63, 'reader'],
  set_error_logging: [200, 'inferred'],
  set_session_identifier: [208, 'inferred'],
  perform_script_on_server_with_callback: [210, 'inferred'],
  add_account: [134, 'inferred'],
  delete_account: [135, 'reader'],
  reset_account_password: [136, 'reader'],
  enable_account: [137, 'reader'],
  re_login: [138, 'reader'],
  change_password: [83, 'inferred'],
  configure_ai_account: [212, 'reader'],
  insert_embedding: [215, 'reader'],
  insert_embedding_in_found_set: [216, 'reader'],
  set_ai_call_logging: [217, 'inferred'],
  perform_semantic_find: [218, 'reader'],
  perform_rag_action: [219, 'reader'],
  generate_response_from_model: [220, 'reader'],
  import_records: [35, 'reader'],
  export_records: [36, 'reader'],
  send_dde_execute: [64, 'inferred'],
  dial_phone: [65, 'inferred'],
  set_multi_user: [84, 'inferred'],
  save_a_copy_as_add_on_package: [96, 'inferred'],
  convert_file: [139, 'inferred'],
  save_records_as_snapshot_link: [152, 'reader'],
  install_plug_in_file: [157, 'reader'],
  insert_audio_video: [159, 'inferred'],
  insert_from_device: [161, 'inferred'],
  enable_touch_keyboard: [174, 'inferred'],
  avplayer_play: [177, 'inferred'],
  avplayer_set_playback_state: [178, 'inferred'],
  avplayer_set_options: [179, 'inferred'],
  configure_region_monitor_script: [185, 'inferred'],
  configure_local_notification: [187, 'inferred'],
  configure_nfc_reading: [201, 'inferred'],
  configure_machine_learning_model: [202, 'inferred'],
  fine_tune_model: [213, 'inferred'],
  perform_sql_query_by_natural_language: [214, 'inferred'],
  configure_regression_model: [222, 'inferred'],
  save_records_as_jsonl: [225, 'inferred'],
  configure_rag_account: [227, 'inferred'],
  configure_persistent_data: [238, 'inferred'],
  insert_image_captions_in_found_set: [240, 'inferred'],
  insert_image_caption: [241, 'inferred'],
  print_pdf: [242, 'inferred'],
  create_pdf: [243, 'inferred'],
  append_pdf: [244, 'inferred'],
  open_pdf: [246, 'inferred'],
  perform_find_by_natural_language: [221, 'reader'],
  configure_prompt_template: [226, 'reader'],
  send_event: [57, 'inferred'],
  perform_applescript: [67, 'inferred'],
  speak: [66, 'inferred'],
};

/** Every Tier-B step type with its FileMaker step id and evidence level (for reports and evals). */
export const TIER_B_STEP_CATALOG: ReadonlyMap<string, { readonly stepId: number; readonly evidence: Evidence }> = new Map([
  ...Object.entries(STRUCTURED).map(([t, [id, ev]]) => [t, { stepId: id, evidence: ev }] as const),
  ...[...SIMPLE_BY_TYPE].filter(([t]) => !(t in STRUCTURED)).map(([t, id]) => [t, { stepId: id, evidence: 'simple' as Evidence }] as const),
]);

// ---------------------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------------------

const VARIABLE_NAME = /^\$\$?[^\s$\[\]][^\s\[\]]*$/;
const NO_DIALOG = 0x80;

function bad(k: TierBKit, msg: string): never {
  return k.ctx.fail('validation-error', 'invalid-script-step-option', `${k.label}: ${msg}`);
}

function undecoded(k: TierBKit, option: string): never {
  return k.ctx.fail(
    'unsupported',
    'unsupported-script-step-option-encoding',
    `${k.label}: the binary encoding of "${option}" has not been established from a FileMaker-written file; leave it unset`,
  );
}

function bool(k: TierBKit, v: unknown, name: string): boolean | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'boolean') bad(k, `${name} must be a boolean`);
  return v;
}

function str(k: TierBKit, v: unknown, name: string): string {
  if (typeof v !== 'string' || v.length === 0) bad(k, `${name} must be a non-empty string`);
  return v;
}

function optStr(k: TierBKit, v: unknown, name: string): string | undefined {
  return v === undefined ? undefined : str(k, v, name);
}

function pick<T extends string>(k: TierBKit, v: unknown, options: readonly T[], name: string): T {
  if (typeof v !== 'string' || !options.includes(v as T)) bad(k, `${name} must be one of ${options.join(', ')}`);
  return v as T;
}

const choice = (k: TierBKit, n: number) => k.rec.writeUInt16BE(n, 22);

function noDialog(k: TierBKit, v: unknown): void {
  if (bool(k, v, 'noDialog')) k.rec[27] |= NO_DIALOG;
}

function toggle(k: TierBKit, v: unknown): void {
  if (typeof v !== 'boolean') bad(k, 'on must be a boolean');
  k.rec[25] = v ? 0x03 : 0x01;
}

function instKv(k: TierBKit, key: number, data: Buffer): void {
  k.params.push({ op: 'put', path: [...k.inst], key: { kind: 'kv', key }, data });
}

function slotKv(k: TierBKit, slot: number, key: number, data: Buffer): void {
  const n = slot - 128;
  k.params.push({ op: 'put', path: [...k.inst, Buffer.of((n >> 8) & 0xff, n & 0xff)], key: { kind: 'kv', key }, data });
}

function optCalc(k: TierBKit, slot: number, v: unknown, name: string, occ?: number): boolean {
  if (v === undefined) return false;
  k.calc(slot, str(k, v, name), name.replace(/Formula$/, ''), occ);
  return true;
}

function variableName(k: TierBKit, v: unknown, name: string): string {
  const s = str(k, v, name);
  if (!VARIABLE_NAME.test(s) || s.length > 255) k.ctx.fail('validation-error', 'invalid-variable-name', `${k.label}: "${s}" is not a $variable name`);
  return s;
}

/** Optional field target (occurrenceId + fieldId together); returns the occurrence id. */
function optFieldTarget(k: TierBKit, s: OptField, writable: boolean): number | undefined {
  if ((s.occurrenceId === undefined) !== (s.fieldId === undefined)) bad(k, 'occurrenceId and fieldId go together');
  if (s.occurrenceId === undefined) return undefined;
  const occ = k.fieldTarget(s.occurrenceId, s.fieldId!, writable);
  k.rec[27] |= 0x01;
  return occ;
}

/** Result target: exactly one of targetVariable (slot 160 text) or target (record field). */
function resultTarget(k: TierBKit, s: ResultTarget, required = true): number | undefined {
  const hasVar = s.targetVariable !== undefined;
  const hasField = s.target !== undefined;
  if (hasVar && hasField) bad(k, 'targetVariable and target are exclusive');
  if (!hasVar && !hasField) {
    if (required) bad(k, 'one of targetVariable or target is required');
    return undefined;
  }
  if (hasVar) {
    k.text(160, variableName(k, s.targetVariable, 'targetVariable'), 'target variable');
    k.rec[6] = 0x02;
    k.rec[7] = 0x01;
    k.rec[8] = 0x00;
    k.rec[12] = 0x02;
    k.rec[13] = 0x01;
    k.rec[14] = 0x20;
    k.rec[19] = 0x01;
    k.rec[27] |= 0x04;
    return undefined;
  }
  const t = s.target!;
  if (!t || typeof t !== 'object') bad(k, 'target must be { occurrenceId, fieldId }');
  const occ = k.fieldTarget(t.occurrenceId, t.fieldId, true);
  k.rec[27] |= 0x01;
  return occ;
}

/**
 * A FileMaker path list (slot 128 key 130): u32 count, then per entry [byte length][kind text]
 * [char count][folder text][byte length][file name text] (script-params.ts pathList).
 */
function pathListBytes(k: TierBKit, entries: readonly string[]): Buffer {
  const parts: Buffer[] = [u32be(entries.length)];
  for (const e of entries) {
    if (typeof e !== 'string' || e.length === 0) bad(k, 'path entries must be non-empty strings');
    const m = /^([a-z]+):(.+)$/.exec(e);
    const kind = m && !e.startsWith('$') ? m[1] : '';
    const rest = m && !e.startsWith('$') ? m[2] : e;
    const slash = e.startsWith('$') ? -1 : rest.lastIndexOf('/');
    const folder = slash >= 0 ? rest.slice(0, slash + 1) : '';
    const name = slash >= 0 ? rest.slice(slash + 1) : rest;
    let kindBytes: Buffer;
    let folderBytes: Buffer;
    let nameBytes: Buffer;
    try {
      kindBytes = encodeText(kind);
      folderBytes = folder ? encodeText(folder) : Buffer.alloc(0);
      nameBytes = encodeText(name);
    } catch (err) {
      k.ctx.fail('unsupported', 'unsupported-file-path-characters', `${k.label}: ${err instanceof Error ? err.message : 'unsupported characters'}`);
    }
    if (kindBytes.length > 255 || folderBytes.length > 255 || nameBytes.length > 255) bad(k, `path "${e}" is too long`);
    parts.push(
      Buffer.of(kindBytes.length),
      kindBytes,
      Buffer.of(folderBytes.length),
      folderBytes,
      Buffer.of(nameBytes.length),
      nameBytes,
    );
  }
  const out = Buffer.concat(parts);
  if (out.length > 228) k.ctx.fail('unsupported', 'unsupported-file-path-length', `${k.label}: the path list exceeds 228 bytes`);
  return out;
}

function paths(k: TierBKit, s: PathOpt, required: boolean): boolean {
  if (s.path !== undefined && s.pathFormula !== undefined) bad(k, 'path and pathFormula are aliases; give one');
  const raw = s.path ?? s.pathFormula;
  if (raw === undefined) {
    if (required) bad(k, 'path is required');
    return false;
  }
  const list = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : bad(k, 'path must be a string or an array of strings');
  if (list.length === 0) bad(k, 'path must name at least one file');
  slotKv(k, 128, 130, pathListBytes(k, list));
  return true;
}

function createFolders(k: TierBKit, v: unknown): void {
  if (bool(k, v, 'createFolders')) k.rec[26] |= 0x02;
}

function refuseTrue(k: TierBKit, v: unknown, name: string): void {
  if (bool(k, v, name)) undecoded(k, name);
}

function dataSource(k: TierBKit, ref: IdOrHandle): void {
  const id = k.ctx.resolveId(ref, 'dataSourceId');
  const known =
    (k.ctx.snapshot.designSchema().dataSources ?? []).some((d: { id: number }) => d.id === id) ||
    k.ctx.results.some((r) => r.id === id && /data_source/.test(r.op));
  if (!known) k.ctx.fail('validation-error', 'unknown-data-source', `${k.label}: data source ${id} does not exist`);
  instKv(k, 32, encodeSerialKey(id));
}

/** Sort-order entry: [4][03 d0 hi lo] [n][serial(field)] 00 01 02 01 00 02 01 00 00 01 00 <order> 00 00 00 00. */
function sortEntry(occId: number, fieldId: number, order: number): Buffer {
  const to = encodeToRef(occId);
  const f = encodeSerialKey(fieldId);
  return Buffer.concat([Buffer.of(to.length), to, Buffer.of(f.length), f, Buffer.from('0001020100020100', 'hex'), Buffer.of(0, 1, 0, order, 0, 0, 0, 0)]);
}

function sortOrderCode(k: TierBKit, v: unknown, valueListId: unknown): number {
  const order = v === undefined ? 'asc' : pick(k, v, ['asc', 'desc', 'valueList'] as const, 'order');
  if (order === 'valueList' || valueListId !== undefined) undecoded(k, 'custom (value list) sort order');
  return order === 'desc' ? 1 : 0;
}

function scriptRefOrName(k: TierBKit, s: { scriptId?: IdOrHandle; scriptNameFormula?: string }, allowName: boolean): void {
  if (s.scriptId !== undefined && s.scriptNameFormula !== undefined) bad(k, 'scriptId and scriptNameFormula are exclusive');
  if (s.scriptId !== undefined) {
    k.writeRef(6, k.script(s.scriptId));
    k.rec[27] |= 0x40;
  } else if (s.scriptNameFormula !== undefined) {
    if (!allowName) bad(k, 'scriptNameFormula is not available on this step');
    k.calc(130, str(k, s.scriptNameFormula, 'scriptNameFormula'), 'script name');
    k.rec[27] |= 0x40;
  }
}

function rawSlot(k: TierBKit, key: string): number {
  const n = Number(key);
  if (!Number.isInteger(n) || n < 128 || n > 254) bad(k, `slot "${key}" must be an integer in 128..254`);
  return n;
}

// ---------------------------------------------------------------------------------------------------------------
// Encoder
// ---------------------------------------------------------------------------------------------------------------

/**
 * Encodes a Tier-B step into `kit.rec` / `kit.params`; returns its FileMaker step id, or undefined when `step.type`
 * is not a Tier-B step (the caller refuses it as unsupported-script-step).
 */
export function encodeTierBStep(k: TierBKit, step: TierBScriptStepSpec): number | undefined {
  // Loosely typed view: every field is validated below.
  const s = step as unknown as Record<string, any>;
  const type = s.type as string;
  const entry = STRUCTURED[type];
  if (!entry) {
    const simple = SIMPLE_BY_TYPE.get(type);
    if (simple !== undefined) return simple;
    if (type === 'raw_step') return rawStep(k, s);
    return undefined;
  }
  const id = entry[0];
  const { rec } = k;

  switch (type) {
    // ---- records & data ----
    case 'sort_records': {
      noDialog(k, s.noDialog);
      refuseTrue(k, s.keepInSortedOrder, 'keepInSortedOrder');
      if (s.fields !== undefined) {
        if (!Array.isArray(s.fields) || s.fields.length === 0) bad(k, 'fields must be a non-empty array');
        const entries = s.fields.map((f: any, i: number) => {
          if (!f || typeof f !== 'object') bad(k, `fields[${i}] must be { occurrenceId, fieldId, order? }`);
          const { occId, fieldId } = k.fieldIds(f.occurrenceId, f.fieldId);
          return sortEntry(occId, fieldId, sortOrderCode(k, f.order, f.valueListId));
        });
        const k10 = Buffer.concat([u32be(entries.length), ...entries]);
        if (k10.length > 228) k.ctx.fail('unsupported', 'unsupported-sort-order-length', `${k.label}: the sort order exceeds 228 bytes (${entries.length} fields)`);
        instKv(k, 10, k10);
        rec[24] |= 0x02; // Restore
        rec[26] |= 0x80; // as FileMaker writes it beside Restore (Charts, Flicks)
      }
      break;
    }
    case 'sort_records_by_field':
      optFieldTarget(k, s, false);
      choice(k, sortOrderCode(k, s.order, undefined) === 1 ? 2 : 1);
      break;
    case 'replace_field_contents': {
      const occ = k.fieldTarget(s.occurrenceId, s.fieldId, true);
      rec[27] |= 0x01;
      noDialog(k, s.noDialog);
      const mode = pick(k, s.mode, ['current', 'serial', 'calculation'] as const, 'mode');
      if (mode === 'serial') undecoded(k, 'Replace with serial numbers');
      if (mode === 'calculation') {
        choice(k, 3);
        k.calc(128, str(k, s.calculationFormula, 'calculationFormula'), 'calculation', occ);
      } else {
        if (s.calculationFormula !== undefined) bad(k, 'calculationFormula requires mode: calculation');
        choice(k, 1);
      }
      break;
    }
    case 'relookup_field_contents':
      k.fieldTarget(s.occurrenceId, s.fieldId, false);
      rec[27] |= 0x01;
      noDialog(k, s.noDialog);
      break;
    case 'set_next_serial_value': {
      const occ = k.fieldTarget(s.occurrenceId, s.fieldId, false);
      rec[27] |= 0x01;
      k.calc(128, str(k, s.valueFormula, 'valueFormula'), 'value', occ);
      break;
    }
    case 'truncate_table': {
      noDialog(k, s.noDialog);
      if (s.tableId !== undefined && s.occurrenceId !== undefined) bad(k, 'tableId and occurrenceId are exclusive');
      let tableId: number | undefined;
      if (s.tableId !== undefined) {
        tableId = k.ctx.resolveId(s.tableId, 'tableId');
        if (!k.ctx.tables.has(tableId)) k.ctx.fail('validation-error', 'unknown-table', `${k.label}: table ${tableId} does not exist`);
      } else if (s.occurrenceId !== undefined) {
        tableId = k.ctx.occurrences.get(k.occurrence(s.occurrenceId))!.tableId;
      }
      if (tableId !== undefined) {
        k.writeRef(6, tableId);
        choice(k, 1);
      }
      break;
    }
    // ---- transactions ----
    case 'open_transaction':
      if (bool(k, s.skipValidation, 'skipValidation')) rec[26] |= 0x01;
      if (bool(k, s.skipEssLock, 'skipEssLock')) rec[26] |= 0x02;
      if (bool(k, s.skipAutoEnter, 'skipAutoEnter')) rec[26] |= 0x10;
      break;
    case 'revert_transaction':
      if (optCalc(k, 128, s.conditionFormula, 'conditionFormula')) rec[26] |= 0x01;
      if (optCalc(k, 129, s.errorCodeFormula, 'errorCodeFormula')) rec[26] |= 0x02;
      if (s.errorMessageFormula !== undefined) {
        if (s.errorCodeFormula === undefined) bad(k, 'errorMessageFormula requires errorCodeFormula');
        optCalc(k, 130, s.errorMessageFormula, 'errorMessageFormula');
      }
      break;
    case 'set_revert_transaction_on_error':
      toggle(k, s.on);
      break;
    // ---- find & selection ----
    case 'perform_quick_find':
      k.calc(128, str(k, s.searchFormula, 'searchFormula'), 'search');
      break;
    case 'find_matching_records':
      optFieldTarget(k, s, false);
      if (s.mode !== undefined) choice(k, { replace: 1, constrain: 2, extend: 3 }[pick(k, s.mode, ['replace', 'constrain', 'extend'] as const, 'mode')]);
      break;
    case 'perform_find_replace':
      noDialog(k, s.noDialog);
      break;
    case 'set_selection': {
      const occ = optFieldTarget(k, s, false);
      optCalc(k, 128, s.startFormula, 'startFormula', occ);
      optCalc(k, 129, s.endFormula, 'endFormula', occ);
      break;
    }
    // ---- Data API, SQL, web ----
    case 'execute_data_api': {
      const occ = resultTarget(k, s);
      k.calc(128, str(k, s.requestFormula, 'requestFormula'), 'request', occ);
      if (bool(k, s.select, 'select')) rec[26] |= 0x10;
      break;
    }
    case 'execute_sql':
      noDialog(k, s.noDialog);
      if (s.dataSourceId !== undefined) dataSource(k, s.dataSourceId);
      k.calc(128, str(k, s.sqlFormula, 'sqlFormula'), 'SQL');
      break;
    case 'open_url':
      noDialog(k, s.noDialog);
      k.calc(128, str(k, s.urlFormula, 'urlFormula'), 'URL');
      break;
    case 'set_web_viewer': {
      const action = pick(k, s.action, ['reset', 'reload', 'goBack', 'goForward', 'setUrl'] as const, 'action');
      choice(k, { reset: 1, reload: 2, goBack: 3, goForward: 4, setUrl: 5 }[action]);
      slotKv(k, 128, 3, Buffer.alloc(2)); // 00 00, as Flicks' Set Web Viewer writes it
      k.calc(128, str(k, s.objectNameFormula, 'objectNameFormula'), 'object name');
      if (action === 'setUrl') k.calc(129, str(k, s.urlFormula, 'urlFormula'), 'URL');
      else if (s.urlFormula !== undefined) bad(k, 'urlFormula requires action: setUrl');
      rec[27] |= 0x02;
      break;
    }
    case 'perform_javascript_in_web_viewer': {
      const args = s.parameters ?? [];
      if (!Array.isArray(args) || args.length > 116) bad(k, 'parameters must be an array of at most 116 formulas');
      k.calc(128, str(k, s.objectNameFormula, 'objectNameFormula'), 'object name');
      k.calc(129, str(k, s.functionNameFormula, 'functionNameFormula'), 'function name');
      slotKv(k, 128, 3, u32be(args.length));
      args.forEach((a: unknown, i: number) => k.calc(138 + i, str(k, a, `parameters[${i}]`), `parameter ${i + 1}`));
      break;
    }
    // ---- files ----
    case 'save_records_as_pdf':
      noDialog(k, s.noDialog);
      paths(k, s, false);
      createFolders(k, s.createFolders);
      if (bool(k, s.append, 'append')) rec[26] |= 0x01;
      refuseTrue(k, s.openAfter, 'openAfter');
      if (s.records !== undefined && pick(k, s.records, ['foundSet', 'current', 'blank'] as const, 'records') !== 'foundSet') undecoded(k, `records: ${s.records}`);
      break;
    case 'save_records_as_excel':
      noDialog(k, s.noDialog);
      paths(k, s, false);
      createFolders(k, s.createFolders);
      refuseTrue(k, s.openAfter, 'openAfter');
      if (s.records !== undefined && pick(k, s.records, ['foundSet', 'current'] as const, 'records') !== 'foundSet') undecoded(k, `records: ${s.records}`);
      break;
    case 'export_field_contents':
      optFieldTarget(k, s, false);
      paths(k, s, false);
      createFolders(k, s.createFolders);
      refuseTrue(k, s.openAfter, 'openAfter');
      break;
    case 'save_a_copy_as':
      paths(k, s, false);
      createFolders(k, s.createFolders);
      if (s.mode !== undefined) choice(k, { copy: 1, compacted: 2, clone: 3, selfContained: 4 }[pick(k, s.mode, ['copy', 'compacted', 'clone', 'selfContained'] as const, 'mode')]);
      break;
    case 'save_a_copy_as_xml':
      paths(k, s, false);
      createFolders(k, s.createFolders);
      break;
    case 'open_file':
      refuseTrue(k, s.hidden, 'hidden');
      if (s.path !== undefined || s.pathFormula !== undefined) undecoded(k, 'Open File by path (FileMaker stores an external data source)');
      if (s.dataSourceId === undefined) bad(k, 'dataSourceId is required');
      dataSource(k, s.dataSourceId);
      break;
    case 'close_file':
      if (s.dataSourceId !== undefined && s.current === true) bad(k, 'dataSourceId and current are exclusive');
      if (s.dataSourceId !== undefined) dataSource(k, s.dataSourceId);
      break;
    case 'get_folder_path':
      k.text(160, variableName(k, s.targetVariable, 'targetVariable'), 'target variable');
      rec[19] = 0x01;
      rec[27] |= 0x04;
      optCalc(k, 128, s.titleFormula, 'titleFormula');
      optCalc(k, 129, s.defaultLocationFormula, 'defaultLocationFormula');
      break;
    case 'get_file_exists':
    case 'get_file_size':
    case 'open_data_file':
      paths(k, s, true);
      resultTarget(k, s);
      break;
    case 'create_data_file':
      paths(k, s, true);
      createFolders(k, s.createFolders);
      break;
    case 'delete_file':
      paths(k, s, true);
      break;
    case 'rename_file':
      paths(k, s, true);
      k.calc(129, str(k, s.newNameFormula, 'newNameFormula'), 'new name');
      break;
    case 'write_to_data_file': {
      k.calc(128, str(k, s.fileIdFormula, 'fileIdFormula'), 'file ID');
      let variable = s.dataVariable as string | undefined;
      if (s.dataFormula !== undefined) {
        if (variable !== undefined) bad(k, 'dataFormula is an alias of dataVariable; give one');
        if (typeof s.dataFormula !== 'string' || !VARIABLE_NAME.test(s.dataFormula)) {
          k.ctx.fail('unsupported', 'unsupported-script-step-option-encoding', `${k.label}: Write to Data File reads a field or a $variable (dataVariable / dataField), not an arbitrary calculation`);
        }
        variable = s.dataFormula;
      }
      resultTarget(k, { targetVariable: variable, target: s.dataField });
      choice(k, bool(k, s.utf8, 'utf8') ? 2 : 1);
      if (bool(k, s.appendLineFeed, 'appendLineFeed')) rec[26] |= 0x02;
      break;
    }
    case 'read_from_data_file':
      k.calc(128, str(k, s.fileIdFormula, 'fileIdFormula'), 'file ID');
      resultTarget(k, s);
      optCalc(k, 129, s.amountFormula, 'amountFormula');
      choice(k, { utf16: 1, utf8: 2, bytes: 3 }[s.readAs === undefined ? 'utf16' : pick(k, s.readAs, ['utf8', 'utf16', 'bytes'] as const, 'readAs')]);
      break;
    case 'get_data_file_position':
      k.calc(128, str(k, s.fileIdFormula, 'fileIdFormula'), 'file ID');
      resultTarget(k, s);
      break;
    case 'set_data_file_position':
      k.calc(128, str(k, s.fileIdFormula, 'fileIdFormula'), 'file ID');
      k.calc(129, str(k, s.positionFormula, 'positionFormula'), 'position');
      break;
    case 'close_data_file':
      k.calc(128, str(k, s.fileIdFormula, 'fileIdFormula'), 'file ID');
      break;
    // ---- insert & editing ----
    case 'insert_text': {
      optFieldTarget(k, s, true);
      if (typeof s.text !== 'string') bad(k, 'text must be a string');
      if (s.text.length > 0) {
        k.text(128, s.text, 'text');
        rec[27] |= 0x04;
      }
      if (bool(k, s.select, 'select')) rec[26] |= 0x10;
      break;
    }
    case 'insert_calculated_result': {
      const occ = optFieldTarget(k, s, true);
      k.calc(128, str(k, s.valueFormula, 'valueFormula'), 'value', occ);
      if (bool(k, s.select, 'select') ?? true) rec[26] |= 0x10;
      break;
    }
    case 'insert_current_date':
    case 'insert_current_time':
    case 'insert_current_user_name':
    case 'insert_from_index':
    case 'insert_from_last_visited':
    case 'cut':
    case 'copy':
    case 'paste':
    case 'clear':
      optFieldTarget(k, s, type === 'paste' || type.startsWith('insert_'));
      if (bool(k, s.select, 'select')) rec[26] |= 0x10;
      break;
    case 'insert_file':
      optFieldTarget(k, s, true);
      paths(k, s, false);
      break;
    case 'insert_picture':
    case 'insert_pdf':
      optFieldTarget(k, s, true);
      break;
    case 'undo_redo':
      choice(k, { undo: 1, redo: 2, toggle: 3 }[s.mode === undefined ? 'undo' : pick(k, s.mode, ['undo', 'redo', 'toggle'] as const, 'mode')]);
      break;
    // ---- windows, UI, menus, printing ----
    case 'move_resize_window': {
      const name = optStr(k, s.nameFormula, 'nameFormula');
      if (name !== undefined && s.current === true) bad(k, 'current and nameFormula are exclusive');
      rec[24] = 0x80;
      rec[27] |= 0x02;
      if (name !== undefined) {
        choice(k, 1);
        k.calc(128, name, 'window name');
      }
      const bounds = [optCalc(k, 129, s.heightFormula, 'heightFormula'), optCalc(k, 130, s.widthFormula, 'widthFormula'), optCalc(k, 131, s.topFormula, 'topFormula'), optCalc(k, 132, s.leftFormula, 'leftFormula')];
      if (!bounds.some(Boolean)) bad(k, 'at least one of heightFormula, widthFormula, topFormula, leftFormula is required');
      break;
    }
    case 'arrange_all_windows':
      if (s.mode !== undefined) {
        choice(k, { tileHorizontally: 1, tileVertically: 2, cascade: 3, bringAllToFront: 4 }[pick(k, s.mode, ['tileHorizontally', 'tileVertically', 'cascade', 'bringAllToFront'] as const, 'mode')]);
      }
      break;
    case 'scroll_window':
      choice(k, { home: 1, end: 2, pageUp: 3, pageDown: 4, toSelection: 5 }[pick(k, s.mode, ['home', 'end', 'pageUp', 'pageDown', 'toSelection'] as const, 'mode')]);
      break;
    case 'view_as':
      choice(k, { form: 1, list: 2, table: 3, cycle: 4 }[pick(k, s.mode, ['form', 'list', 'table', 'cycle'] as const, 'mode')]);
      break;
    case 'show_hide_toolbars':
    case 'show_hide_menubar':
    case 'show_hide_text_ruler':
      choice(k, { show: 1, hide: 2, toggle: 3 }[pick(k, s.mode, ['show', 'hide', 'toggle'] as const, 'mode')]);
      if (bool(k, s.lock, 'lock')) rec[25] |= 0x08;
      break;
    case 'allow_formatting_bar':
    case 'set_layout_object_animation':
    case 'set_ai_call_logging':
      toggle(k, s.on);
      break;
    case 'set_zoom_level': {
      const LEVELS = [25, 50, 75, 100, 150, 200, 300, 400];
      if ((s.level === undefined) === (s.levelFormula === undefined)) bad(k, 'exactly one of level or levelFormula is required');
      if (s.levelFormula !== undefined) {
        choice(k, 11);
        k.calc(128, str(k, s.levelFormula, 'levelFormula'), 'zoom');
      } else if (s.level === 'in' || s.level === 'out') {
        choice(k, s.level === 'in' ? 9 : 10);
      } else {
        const i = LEVELS.indexOf(s.level);
        if (i < 0) bad(k, `level must be one of ${LEVELS.join(', ')}, "in" or "out"`);
        choice(k, i + 1);
      }
      if (bool(k, s.lock, 'lock')) rec[25] |= 0x08;
      break;
    }
    case 'install_menu_set': {
      if (s.menuSetId === undefined) bad(k, 'menuSetId is required');
      const mid = k.ctx.resolveId(s.menuSetId, 'menuSetId');
      const known =
        mid === 1 ||
        (k.ctx.snapshot.designSchema().customMenuSets ?? []).some((m: { id: number }) => m.id === mid) ||
        k.ctx.results.some((r) => r.id === mid && /menu_set/.test(r.op));
      if (!known) k.ctx.fail('validation-error', 'unknown-menu-set', `${k.label}: menu set ${mid} does not exist`);
      k.writeRef(6, mid);
      if (bool(k, s.useAsDefault, 'useAsDefault')) rec[26] |= 0x02;
      break;
    }
    case 'install_ontimer_script':
      if (s.scriptId === undefined && (s.parameterFormula !== undefined || s.intervalFormula !== undefined)) {
        bad(k, 'parameterFormula and intervalFormula need scriptId (no script cancels the timer)');
      }
      scriptRefOrName(k, s, false);
      optCalc(k, 128, s.parameterFormula, 'parameterFormula');
      optCalc(k, 129, s.intervalFormula, 'intervalFormula');
      break;
    case 'print_setup':
    case 'print':
      noDialog(k, s.noDialog);
      break;
    case 'send_mail': {
      noDialog(k, s.noDialog);
      const keys = ['toFormula', 'ccFormula', 'bccFormula', 'subjectFormula', 'messageFormula'];
      keys.forEach((key, i) => optCalc(k, 128 + i, s[key], key));
      break;
    }
    case 'set_error_logging':
      toggle(k, s.on);
      optCalc(k, 128, s.customDebugInfoFormula, 'customDebugInfoFormula');
      break;
    case 'set_session_identifier':
      k.calc(128, str(k, s.identifierFormula, 'identifierFormula'), 'identifier');
      break;
    case 'perform_script_on_server_with_callback':
      if (s.callbackScriptId !== undefined) undecoded(k, 'callback script');
      if (s.scriptId === undefined && s.scriptNameFormula === undefined) bad(k, 'one of scriptId or scriptNameFormula is required');
      scriptRefOrName(k, s, true);
      optCalc(k, 128, s.parameterFormula, 'parameterFormula');
      break;
    // ---- accounts ----
    case 'add_account': {
      k.calc(128, str(k, s.accountNameFormula, 'accountNameFormula'), 'account name');
      k.calc(129, str(k, s.passwordFormula, 'passwordFormula'), 'password');
      if (s.privilegeSetId === undefined) bad(k, 'privilegeSetId is required');
      const pid = k.ctx.resolveId(s.privilegeSetId, 'privilegeSetId');
      const known =
        (k.ctx.snapshot.designSchema().privilegeSets ?? []).some((p: { id: number }) => p.id === pid) ||
        k.ctx.results.some((r) => r.id === pid && /privilege_set/.test(r.op));
      if (!known) k.ctx.fail('validation-error', 'unknown-privilege-set', `${k.label}: privilege set ${pid} does not exist`);
      k.writeRef(6, pid);
      if (bool(k, s.expirePassword, 'expirePassword')) rec[27] |= 0x02;
      break;
    }
    case 'delete_account':
      noDialog(k, s.noDialog);
      k.calc(128, str(k, s.accountNameFormula, 'accountNameFormula'), 'account name');
      break;
    case 'reset_account_password':
      k.calc(128, str(k, s.accountNameFormula, 'accountNameFormula'), 'account name');
      k.calc(129, str(k, s.passwordFormula, 'passwordFormula'), 'password');
      if (bool(k, s.expirePassword, 'expirePassword')) rec[27] |= 0x02;
      break;
    case 'enable_account':
      k.calc(128, str(k, s.accountNameFormula, 'accountNameFormula'), 'account name');
      if (typeof s.activate !== 'boolean') bad(k, 'activate must be a boolean');
      choice(k, s.activate ? 1 : 0);
      break;
    case 're_login':
      noDialog(k, s.noDialog);
      optCalc(k, 128, s.accountNameFormula, 'accountNameFormula');
      optCalc(k, 129, s.passwordFormula, 'passwordFormula');
      break;
    case 'change_password':
      noDialog(k, s.noDialog);
      optCalc(k, 128, s.oldPasswordFormula, 'oldPasswordFormula');
      optCalc(k, 129, s.newPasswordFormula, 'newPasswordFormula');
      break;
    // ---- AI & misc ----
    case 'configure_ai_account':
      if (s.provider !== undefined) undecoded(k, 'provider');
      k.calc(129, str(k, s.accountNameFormula, 'accountNameFormula'), 'account name');
      optCalc(k, 130, s.endpointFormula, 'endpointFormula');
      optCalc(k, 131, s.apiKeyFormula, 'apiKeyFormula');
      break;
    case 'insert_embedding': {
      const occ = resultTarget(k, s);
      k.calc(129, str(k, s.accountNameFormula, 'accountNameFormula'), 'account name', occ);
      k.calc(130, str(k, s.modelFormula, 'modelFormula'), 'model', occ);
      k.calc(131, str(k, s.inputFormula, 'inputFormula'), 'input', occ);
      break;
    }
    case 'insert_embedding_in_found_set': {
      for (const o of ['replaceTarget', 'continueOnError', 'showSummary']) if (s[o] !== undefined) undecoded(k, o);
      const occ = k.fieldTarget(s.occurrenceId, s.fieldId, true);
      rec[27] |= 0x01;
      k.calc(129, str(k, s.accountNameFormula, 'accountNameFormula'), 'account name', occ);
      k.calc(130, str(k, s.modelFormula, 'modelFormula'), 'model', occ);
      const src = s.sourceField;
      if (!src || typeof src !== 'object') bad(k, 'sourceField must be { occurrenceId, fieldId }');
      const ids = k.fieldIds(src.occurrenceId, src.fieldId);
      // Slot 131 key 16: the source field as a record keeps it at bytes 6 and 12 ([size][len][path] at 0 and 6).
      const to = encodeToRef(ids.occId);
      const f = encodeSerialKey(ids.fieldId);
      const ref = Buffer.alloc(6 + 1 + f.length);
      ref[0] = to.length;
      to.copy(ref, 1);
      ref[6] = f.length;
      f.copy(ref, 7);
      slotKv(k, 131, 16, ref);
      break;
    }
    case 'perform_semantic_find': {
      const occ = k.fieldTarget(s.occurrenceId, s.fieldId, false);
      rec[27] |= 0x01;
      k.calc(129, str(k, s.accountNameFormula, 'accountNameFormula'), 'account name', occ);
      const queryBy = s.queryBy === undefined ? 'naturalLanguage' : pick(k, s.queryBy, ['naturalLanguage', 'vectorData'] as const, 'queryBy');
      if (queryBy === 'naturalLanguage') {
        k.calc(130, str(k, s.inputFormula, 'inputFormula'), 'input', occ);
        k.calc(132, str(k, s.modelFormula, 'modelFormula'), 'model', occ);
        if (s.vectorFormula !== undefined) bad(k, 'vectorFormula requires queryBy: vectorData');
      } else {
        k.calc(137, str(k, s.vectorFormula, 'vectorFormula'), 'vector', occ);
        if (s.inputFormula !== undefined) bad(k, 'inputFormula requires queryBy: naturalLanguage');
        optCalc(k, 132, s.modelFormula, 'modelFormula', occ);
      }
      optCalc(k, 131, s.returnCountFormula, 'returnCountFormula', occ);
      optCalc(k, 133, s.thresholdFormula, 'thresholdFormula', occ);
      instKv(k, 136, u32be(queryBy === 'naturalLanguage' ? 1 : 2));
      if (s.recordSet !== undefined) instKv(k, 135, u32be({ allRecords: 1, currentFoundSet: 2 }[pick(k, s.recordSet, ['allRecords', 'currentFoundSet'] as const, 'recordSet')]));
      if (s.condition !== undefined) {
        const c = pick(k, s.condition, ['greaterThan', 'lessThan', 'equalTo', 'greaterThanOrEqualTo', 'lessThanOrEqualTo'] as const, 'condition');
        instKv(k, 134, u32be(['greaterThan', 'lessThan', 'equalTo', 'greaterThanOrEqualTo', 'lessThanOrEqualTo'].indexOf(c) + 1));
      }
      break;
    }
    case 'perform_rag_action': {
      const occ = resultTarget(k, s, false);
      k.calc(129, str(k, s.ragAccountNameFormula, 'ragAccountNameFormula'), 'RAG account', occ);
      optCalc(k, 130, s.spaceIdFormula, 'spaceIdFormula', occ);
      instKv(k, 133, u32be({ addData: 1, sendPrompt: 2, removeData: 3 }[pick(k, s.action, ['addData', 'sendPrompt', 'removeData'] as const, 'action')]));
      if (s.dataSource !== undefined) {
        const ds = ['fromText', 'fromFile', 'fromFileAsync', 'fromContainer', 'fromContainerAsync'] as const;
        instKv(k, 131, u32be(ds.indexOf(pick(k, s.dataSource, ds, 'dataSource')) + 1));
      }
      optCalc(k, 142, s.tokensPerChunkFormula, 'tokensPerChunkFormula', occ);
      break;
    }
    case 'generate_response_from_model': {
      const occ = resultTarget(k, s);
      k.calc(129, str(k, s.accountNameFormula, 'accountNameFormula'), 'account name', occ);
      k.calc(130, str(k, s.modelFormula, 'modelFormula'), 'model', occ);
      k.calc(131, str(k, s.promptFormula, 'promptFormula'), 'prompt', occ);
      optCalc(k, 133, s.instructionsFormula, 'instructionsFormula', occ);
      if (s.messagesVariable !== undefined) k.text(135, variableName(k, s.messagesVariable, 'messagesVariable'), 'messages variable');
      if (s.historyVariable !== undefined) k.text(136, variableName(k, s.historyVariable, 'historyVariable'), 'history variable');
      optCalc(k, 137, s.historyCountFormula, 'historyCountFormula', occ);
      optCalc(k, 139, s.historyRepetitionFormula, 'historyRepetitionFormula', occ);
      break;
    }
    case 'perform_find_by_natural_language': {
      const occ = resultTarget(k, s, false);
      k.calc(129, str(k, s.accountNameFormula, 'accountNameFormula'), 'account name', occ);
      k.calc(130, str(k, s.modelFormula, 'modelFormula'), 'model', occ);
      k.calc(131, str(k, s.promptFormula, 'promptFormula'), 'prompt', occ);
      optCalc(k, 133, s.parametersFormula, 'parametersFormula', occ);
      optCalc(k, 135, s.templateNameFormula, 'templateNameFormula', occ);
      break;
    }
    case 'configure_prompt_template':
      k.calc(129, str(k, s.templateNameFormula, 'templateNameFormula'), 'template name');
      optCalc(k, 131, s.sqlPromptFormula, 'sqlPromptFormula');
      optCalc(k, 132, s.naturalLanguagePromptFormula, 'naturalLanguagePromptFormula');
      if (s.requestType !== undefined) {
        pick(k, s.requestType, ['sqlQuery'] as const, 'requestType');
        instKv(k, 133, u32be(1));
      }
      break;
    case 'send_event':
    case 'perform_applescript':
    case 'speak':
      k.calc(128, str(k, s.textFormula, 'textFormula'), 'text');
      break;
    case 'import_records':
    case 'export_records':
      noDialog(k, s.noDialog);
      paths(k, s, false);
      if (s.type === 'export_records') createFolders(k, s.createFolders);
      if (s.format !== undefined) {
        const fmt = str(k, s.format, 'format').padEnd(4, ' ').slice(0, 4);
        instKv(k, 134, Buffer.from(fmt, 'ascii'));
      }
      break;
    case 'save_records_as_snapshot_link':
    case 'save_a_copy_as_add_on_package':
    case 'convert_file':
    case 'save_records_as_jsonl':
    case 'create_pdf':
      noDialog(k, s.noDialog);
      paths(k, s, false);
      createFolders(k, s.createFolders);
      break;
    case 'print_pdf':
    case 'append_pdf':
    case 'open_pdf':
      noDialog(k, s.noDialog);
      paths(k, s, false);
      break;
    case 'install_plug_in_file':
    case 'insert_audio_video':
      optFieldTarget(k, s, true);
      paths(k, s, false);
      break;
    case 'insert_from_device': {
      optFieldTarget(k, s, true);
      if (s.source !== undefined) {
        const srcs = ['music', 'photoLibrary', 'camera', 'videoCamera', 'microphone', 'barcode', 'signature'] as const;
        choice(k, srcs.indexOf(pick(k, s.source, srcs, 'source')) + 1);
      }
      break;
    }
    case 'set_multi_user': {
      const m = s.mode === undefined ? 'on' : pick(k, s.mode, ['on', 'onHidden', 'off'] as const, 'mode');
      choice(k, m === 'on' ? 1 : m === 'onHidden' ? 2 : 3);
      break;
    }
    case 'enable_touch_keyboard': {
      const m = s.mode === undefined ? 'toggle' : pick(k, s.mode, ['on', 'off', 'toggle'] as const, 'mode');
      choice(k, m === 'on' ? 1 : m === 'off' ? 2 : 3);
      break;
    }
    case 'send_dde_execute':
      optCalc(k, 128, s.serviceFormula, 'serviceFormula');
      optCalc(k, 129, s.topicFormula, 'topicFormula');
      optCalc(k, 130, s.commandsFormula, 'commandsFormula');
      break;
    case 'dial_phone':
      noDialog(k, s.noDialog);
      optCalc(k, 128, s.numberFormula, 'numberFormula');
      break;
    case 'avplayer_play': {
      const occ = optFieldTarget(k, s, false);
      optCalc(k, 128, s.urlFormula, 'urlFormula', occ);
      if (s.presentation !== undefined) {
        const ps = ['fullScreen', 'embedded', 'audioOnly'] as const;
        choice(k, ps.indexOf(pick(k, s.presentation, ps, 'presentation')) + 1);
      }
      break;
    }
    case 'avplayer_set_playback_state': {
      const st = s.state === undefined ? 'playing' : pick(k, s.state, ['stopped', 'playing', 'paused'] as const, 'state');
      choice(k, st === 'stopped' ? 1 : st === 'playing' ? 2 : 3);
      break;
    }
    case 'avplayer_set_options': {
      if (s.presentation !== undefined) {
        const ps = ['fullScreen', 'embedded', 'audioOnly'] as const;
        choice(k, ps.indexOf(pick(k, s.presentation, ps, 'presentation')) + 1);
      }
      optCalc(k, 128, s.positionFormula, 'positionFormula');
      optCalc(k, 129, s.startOffsetFormula, 'startOffsetFormula');
      optCalc(k, 130, s.endOffsetFormula, 'endOffsetFormula');
      break;
    }
    case 'configure_region_monitor_script': {
      const mon = s.monitor === undefined ? 'iBeacon' : pick(k, s.monitor, ['iBeacon', 'geofence'] as const, 'monitor');
      choice(k, mon === 'iBeacon' ? 1 : 2);
      optCalc(k, 128, s.nameFormula, 'nameFormula');
      if (s.scriptId !== undefined) k.writeRef(6, k.script(s.scriptId));
      optCalc(k, 129, s.parameterFormula, 'parameterFormula');
      break;
    }
    case 'configure_local_notification': {
      const act = s.action === undefined ? 'queue' : pick(k, s.action, ['queue', 'clear'] as const, 'action');
      choice(k, act === 'queue' ? 1 : 2);
      optCalc(k, 128, s.nameFormula, 'nameFormula');
      if (s.scriptId !== undefined) k.writeRef(6, k.script(s.scriptId));
      optCalc(k, 129, s.titleFormula, 'titleFormula');
      optCalc(k, 130, s.bodyFormula, 'bodyFormula');
      optCalc(k, 131, s.delayFormula, 'delayFormula');
      break;
    }
    case 'configure_nfc_reading': {
      const act = s.action === undefined ? 'read' : pick(k, s.action, ['read', 'cancel'] as const, 'action');
      choice(k, act === 'read' ? 1 : 2);
      if (s.scriptId !== undefined) k.writeRef(6, k.script(s.scriptId));
      optCalc(k, 128, s.parameterFormula, 'parameterFormula');
      optCalc(k, 129, s.timeoutFormula, 'timeoutFormula');
      break;
    }
    case 'configure_machine_learning_model': {
      const op = s.operation === undefined ? 'general' : pick(k, s.operation, ['vision', 'general', 'unload'] as const, 'operation');
      choice(k, op === 'vision' ? 1 : op === 'general' ? 2 : 3);
      const occ = optFieldTarget(k, s, false);
      optCalc(k, 128, s.nameFormula, 'nameFormula', occ);
      break;
    }
    case 'fine_tune_model': {
      const occ = resultTarget(k, s, false);
      optCalc(k, 129, s.accountNameFormula, 'accountNameFormula', occ);
      optCalc(k, 130, s.baseModelFormula, 'baseModelFormula', occ);
      optCalc(k, 131, s.trainingDataFormula, 'trainingDataFormula', occ);
      break;
    }
    case 'perform_sql_query_by_natural_language': {
      const occ = resultTarget(k, s, false);
      optCalc(k, 129, s.accountNameFormula, 'accountNameFormula', occ);
      optCalc(k, 130, s.modelFormula, 'modelFormula', occ);
      optCalc(k, 131, s.promptFormula, 'promptFormula', occ);
      optCalc(k, 132, s.tablesFormula, 'tablesFormula', occ);
      optCalc(k, 135, s.templateNameFormula, 'templateNameFormula', occ);
      break;
    }
    case 'configure_regression_model': {
      const op = s.operation === undefined ? 'train' : pick(k, s.operation, ['train', 'unload'] as const, 'operation');
      choice(k, op === 'train' ? 1 : 2);
      optCalc(k, 128, s.nameFormula, 'nameFormula');
      break;
    }
    case 'configure_rag_account':
      optCalc(k, 129, s.accountNameFormula, 'accountNameFormula');
      optCalc(k, 130, s.endpointFormula, 'endpointFormula');
      optCalc(k, 131, s.apiKeyFormula, 'apiKeyFormula');
      break;
    case 'configure_persistent_data': {
      const act = s.action === undefined ? 'set' : pick(k, s.action, ['set', 'get', 'clear'] as const, 'action');
      choice(k, act === 'set' ? 1 : act === 'get' ? 2 : 3);
      const occ = resultTarget(k, s, false);
      optCalc(k, 128, s.keyFormula, 'keyFormula', occ);
      optCalc(k, 129, s.valueFormula, 'valueFormula', occ);
      break;
    }
    case 'insert_image_caption':
    case 'insert_image_captions_in_found_set': {
      const occ = optFieldTarget(k, s, true);
      optCalc(k, 129, s.accountNameFormula, 'accountNameFormula', occ);
      optCalc(k, 130, s.modelFormula, 'modelFormula', occ);
      optCalc(k, 131, s.promptFormula, 'promptFormula', occ);
      break;
    }
    default:
      return undefined;
  }
  return id;
}

/** raw_step: any step id listed in script-steps.ts, with an optional choice, dialog / on flags and slots. */
function rawStep(k: TierBKit, s: Record<string, any>): number {
  if ((s.stepId === undefined) === (s.stepName === undefined)) bad(k, 'exactly one of stepId or stepName is required');
  let id: number | undefined;
  if (s.stepName !== undefined) {
    id = scriptStepId(str(k, s.stepName, 'stepName'));
  } else if (Number.isInteger(s.stepId)) {
    id = s.stepId;
  }
  if (id === undefined || scriptStepName(id).startsWith('Unknown step') || !SCRIPT_STEP_NAMES.includes(scriptStepName(id))) {
    k.ctx.fail('unsupported', 'unsupported-script-step', `${k.label}: ${s.stepName !== undefined ? `"${String(s.stepName)}"` : String(s.stepId)} is not a FileMaker script step`);
  }
  if (id === 89) bad(k, 'use { type: "comment", text } for comments');
  if (s.choice !== undefined) {
    if (!Number.isInteger(s.choice) || s.choice < 0 || s.choice > 0xffff) bad(k, 'choice must be an integer in 0..65535');
    choice(k, s.choice);
  }
  noDialog(k, s.noDialog);
  if (s.on !== undefined) toggle(k, s.on);
  const obj = (v: unknown, name: string): [string, unknown][] => {
    if (v === undefined) return [];
    if (!v || typeof v !== 'object' || Array.isArray(v)) bad(k, `${name} must be an object of slot -> text`);
    return Object.entries(v as object);
  };
  const used = new Set<number>();
  for (const [key, f] of obj(s.slots, 'slots')) {
    const slot = rawSlot(k, key);
    used.add(slot);
    k.calc(slot, str(k, f, `slots[${key}]`), `slot ${slot}`);
  }
  for (const [key, t] of obj(s.textSlots, 'textSlots')) {
    const slot = rawSlot(k, key);
    if (used.has(slot)) bad(k, `slot ${slot} is given as both a calculation and text`);
    k.text(slot, str(k, t, `textSlots[${key}]`), `slot ${slot} text`);
    k.rec[27] |= 0x04;
  }
  return id!;
}
