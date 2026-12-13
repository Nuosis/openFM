import json, hashlib
R='fixtures/runs/cp0-oracle/'
cases=json.load(open(R+'cases.json')); privs=json.load(open(R+'privs.json'))
inv={f:json.load(open(R+f+'.inventory.json')) for f in ['Charts','Flicks']}
C=cases['files']['Charts']; F=cases['files']['Flicks']
sha=lambda p: hashlib.sha256(open(p,'rb').read()).hexdigest()
XML='fm-xml'; NR='native-reader'; BOTH='fm-xml+native-reader'
def layout(f,i): return next(l for l in inv[f]['layouts'] if l['id']==i)
def lsum(f,i):
    l=layout(f,i)
    return {'layoutId':i,'name':l['name'],'tableOccurrenceId':l['tableOccurrenceId'],'tableOccurrenceXmlId':l['tableOccurrenceId']+1064960,'tableOccurrence':l['tableOccurrence'],
            'view':l['view'] or 'form (no view byte decoded)','themeId':l['themeId'],'parts':[p['kind'] for p in l['parts']],
            'fieldBindings':[{'objectId':x['id'],'occurrenceId':x['to'],'occurrence':x['toName'],'fieldId':x['fieldId'],'field':x['field'],'display':x['display'],'valueListId':x['valueListId'],'portalObjectId':x['inPortal']} for x in l['fields']],
            'source':BOTH}
pset=lambda f: [{'id':r['id'],'name':p['name'],'recordKey2':r['kv'].get('2'),'otherKey10':r['kv'].get('10'),'child9':r['child9']['kv'] if r['child9'] else None,'child9Extra':(r['child9']['children'] or r['child9']['kvLong']) if r['child9'] else None,'perTableChild5':r['child5'],'readerUndecoded':p['undecoded']} for r,p in zip(privs[f]['raw'],privs[f]['reader'])]
out={
 'schema':'fm-rebuild/client-read-cases/1','packet':'CP0 (fmr-plan-02 §8)','captured':'2026-12-10 PDT','capturedBy':'Opus 5.5 worker W3 (fmr-CP0)',
 'status':'frozen for C1a; B5/B6 resolved in CP1 decoder, B7 decided (client admission = fmwebdirect or fmapp + S1 record admission + layout rule; OData keeps fmodata); B1-B4 unresolved',
 'provenance':{
  'sources':{
   XML:'FileMaker\'s own catalog export: runtime/tools/fm26.0.3/bin/FMDeveloperTool --saveAsXML <copy> Admin <public blank credential> -t <out>.xml -id -q, run on fixtures/runs/cp0-oracle/{Charts,Flicks}-xml.fmp12 (copies). FMSaveAsXML 2.3.0.0. Catalog, layouts, value lists, privileges; no record data.',
   NR:'Engine reader <upstream-reader>/engine at 907e8f9d83b36792fb6ef759be11af483d5f8ab7, imported read-only by scripts in ops/client-cases/ on copies fixtures/runs/cp0-oracle/{Charts,Flicks}-reader.fmp12. Same decoder lineage as vendor/fmp12-reader: it cannot detect decoder faults the server shares.',
   'derived':'Computed from native-reader record values by the stated rule (join, find, sort, sum). The rule is a model of FileMaker behaviour, not a FileMaker observation.'},
  'tools':{'FMDeveloperTool-26.0.3':'b7f29c586cc6712a3efca63d79182ff77f153f349ae77f1c9d0f997016616cf7'},
  'artifacts':{p:sha(R+p) for p in ['Charts.xml','Flicks.xml','Charts.inventory.json','Flicks.inventory.json','cases.json','privs.json']},
  'artifactDir':'fixtures/runs/cp0-oracle/ (ignored; scripts in ops/client-cases/)',
  'noIndependentRecordOracle':'No FileMaker tool on this host exports record data or renders layouts headlessly; record-level expectations are native-reader/derived only (see blockers B4).'},
 'files':{
  'Charts':{'input':'fixtures/inputs/Charts.fmp12','sha256':sha('fixtures/inputs/Charts.fmp12'),'bytes':2740224,'hostedAs':'Charts: client channel needs devGrantClientToFullAccess:true (Charts grants fmwebdirect/fmapp to no set; the fmodata flag does not admit a client); OData uses devGrantFmodataToFullAccess:true',
    'principal':{'account':'Admin','accountId':2,'privilegeSetId':1,'credentialRef':'public blank credential (the public sample ships it; same as evals/s1); not in fixtures/private/credentials.json'},
    'counts':C['counts']},
  'Flicks':{'input':'fixtures/inputs/Flicks.fmp12','sha256':sha('fixtures/inputs/Flicks.fmp12'),'bytes':3940352,'hostedAs':'Flicks: client channel admitted natively (set 1 is an fmapp member; no client override needed); OData uses devGrantFmodataToFullAccess:true',
    'principal':{'account':'Admin','accountId':2,'privilegeSetId':1,'credentialRef':'public blank credential; not in fixtures/private/credentials.json'},
    'counts':F['counts']},
  'NativeCore':{'input':'fixtures/originals/NativeCore-schema.fmp12','sha256':'43d9a37eed5c0d0ede35a266b8ac3d65a908e1681d590fe4d5bd8bd4e24c5416','layouts':0,'records':0,'credentialRef':'fixtures/private/credentials.json -> NativeCore.{admin,reader,editor,no_odata,disabled,unicode}'},
  'NativeOther':{'input':'fixtures/originals/NativeOther-schema.fmp12','sha256':'71251565ded17c8d7c90824a6249d726f2ac8d9efeada46d32bb2058499d1147','layouts':0,'records':0,'credentialRef':'fixtures/private/credentials.json -> NativeOther.{...}'}},
 'idConventions':{'tableOccurrence':'Native reader id; FileMaker XML id = native id + 1064960 (e.g. Flicks MOVIE 391 = XML 1065351). Both checked for every occurrence used below.',
   'layout,object,field,valueList,relationship':'Same ids in FileMaker XML and native reader.','record':'Native record id (ROWID in OData). Unsorted browse order = ascending record id in every table used (reader yields ascending ids; FileMaker creation order assumed equal).'},
 'cases':{}}
K=out['cases']
K['A1']={'criterion':'Browse first/next/previous on an actual native layout, both files',
 'Charts':{**lsum('Charts',31),'foundCount':C['A1']['count'],'records':[{'recordId':r['id'],'values':{'Name':r['Name'],'GPA':r['GPA'],'Study Hours per Week':r['StudyHours']},'source':NR} for r in C['A1']['firstThree']],'lastRecordId':C['A1']['lastId'],
   'labels':['Name','GPA','Study Hours per Week'],'display':'No data format on these field objects (reader format null); stored text shown as entered, e.g. GPA ".1".',
   'secondLayout':{**lsum('Charts',45),'note':'Form layout with portal (A3) and a chart (unavailable in C1a). Theme 5 River vs layout 31 theme 1 Cool Gray (A7).'}},
 'Flicks':{**lsum('Flicks',117),'foundCount':F['counts']['movie'],'lastRecordId':F['A1']['lastId'],
   'records':[{'recordId':661,'values':{'ID':'MOVIE-04EA1869-4A0D-4C84-B7C1-63503BE9EC30','created':'2/15/2026 6:24:27 PM','created_by':'Admin','modified':'2/15/2026 6:24:27 PM','modified_by':'Admin','year':'2016','flag_isActive':'1','id_active':'MOVIE-04EA1869-4A0D-4C84-B7C1-63503BE9EC30','title_year':'A: The Gray Road|2016','title_year_display':'A: The Gray Road (2016)','movie.TITLE~display::title':'A: The Gray Road','SOLUTION__all::name':'Flicks Web Viewer Framework','const_alternative_gt':'alternative','const_original_gt':'original','const_display_gt':'display'},
                'valueProvenance':{'movie.TITLE~display::title':{'relationshipId':269,'relatedRecordIds':[1251],'relatedTable':'TITLE (173)'},'SOLUTION__all::name':{'relationshipId':314,'join':'cartesian','relatedRecordIds':[1],'relatedTable':'SOLUTION (132)'},'const_alternative_gt':{'storage':'saved global'},'const_original_gt':{'storage':'saved global'},'const_display_gt':{'storage':'saved global'}},
                'empty':['-','__','flag_toWatch','___','timestamp_trigger','description','runtime'],'source':NR},
              {'recordId':662,'values':{'ID':'MOVIE-C9EBF107-375E-4CCC-A7C3-E8662FF7C0B4','year':'2019','title_year':'B: Star Forge|2019','title_year_display':'B: Star Forge (2019)','movie.TITLE~display::title':'B: Star Forge','SOLUTION__all::name':'Flicks Web Viewer Framework'},
                'valueProvenance':{'movie.TITLE~display::title':{'relationshipId':269,'relatedRecordIds':[1252],'relatedTable':'TITLE (173)'},'SOLUTION__all::name':{'relationshipId':314,'join':'cartesian','relatedRecordIds':[1],'relatedTable':'SOLUTION (132)'}},'source':NR}],
   'note':'Table view layout. Object 50 SOLUTION__all::name is browse-view-only (reader behavior). Objects 29 and 40 carry OnObjectSave/OnObjectModify triggers (XML): never run in read-only C1a.'}}
K['A2']={'criterion':'Multi-field find, two-key sort both directions, paging, clear, no-match',
 'Charts':{'layoutId':17,'occurrenceId':132,'note':'Layout 17 Congress binds 9 summary fields and 2 stored calcs; use it for find/sort only, or render those objects as unsupported until C1b.',
   'find':{'type':'AND','criteria':[{'fieldId':2,'field':'State','op':'equals','value':'California'},{'fieldId':3,'field':'Party','op':'equals','value':'D'},{'fieldId':15,'field':'Chamber','op':'equals','value':'House'}]},
   'expectedCount':C['A2']['count'],'expectedIdsUnsorted':C['A2']['unsortedIds'],
   'sorts':[{'keys':[{'fieldId':14,'field':'District','dir':'asc','type':'number'},{'fieldId':1,'field':'Name','dir':'asc','type':'text'}],'expectedIds':C['A2']['sortDistrictAscNameAsc']},
            {'keys':[{'fieldId':14,'field':'District','dir':'desc','type':'number'},{'fieldId':1,'field':'Name','dir':'desc','type':'text'}],'expectedIds':C['A2']['sortDistrictDescNameDesc']}],
   'pagingSuggestion':'pageSize 10 gives pages of 10/10/10/5',
   'noMatch':{'find':{'fieldId':2,'field':'State','op':'equals','value':'Atlantis'},'expectedCount':0},
   'source':'derived (exact and case-insensitive equality give the same 35 records; District ties: 34 distinct values over 35 rows, ties broken by Name)'},
 'Flicks':{'layoutId':117,'occurrenceId':391,
   'find':{'type':'AND','criteria':[{'occurrenceId':393,'occurrence':'movie.TITLE~display','fieldId':13,'field':'title','op':'contains','value':'Gray','relationshipId':269},{'occurrenceId':391,'fieldId':24,'field':'year','op':'numeric-equals','value':'2016'}]},
   'expectedIds':[661],'confirmed':'Record 661 (MOVIE ID MOVIE-04EA1869-4A0D-4C84-B7C1-63503BE9EC30), related TITLE 1251 "A: The Gray Road", year 2016. Substring and FileMaker word-start matching give the same result; it is the only title containing gray/grey. 10 movies have year 2016.',
   'sorts':[{'keys':[{'occurrenceId':393,'fieldId':13,'field':'movie.TITLE~display::title','dir':'asc','type':'text','related':'first related record (each movie has exactly 1)'},{'fieldId':24,'field':'year','dir':'asc','type':'number'}],'scope':'all 100 records (no find)','expectedIds':F['A2']['sortRelatedTitleAscYearAsc']},
            {'keys':[{'occurrenceId':393,'fieldId':13,'dir':'desc'},{'fieldId':24,'dir':'desc'}],'scope':'all 100 records','expectedIds':F['A2']['sortRelatedTitleDescYearDesc']}],
   'sortNotes':'Titles carry letter prefixes ("A:", "AA:", "B:" ...); no related-title ties; ICU en collation and lowercase code-point order give the same order.',
   'noMatch':{'find':{'fieldId':24,'field':'year','op':'numeric-equals','value':'1800'},'expectedCount':0},
   'source':'derived'}}
K['A3']={'criterion':'Portal browsing, parent changes, paging, parent with no children, same-table distinct occurrences',
 'Charts':{'layoutId':45,'parentOccurrenceId':135,'portalObjectId':23,'portalOccurrenceId':138,'portalOccurrenceXmlId':1065098,'relationshipId':1,'predicates':[{'left':'NW Customers::Customer (135/1)','op':'=','right':'NW SalespersonCustomers::Customer (138/2)'}],
   'portal':{'rows':9,'initialRow':1,'scrolling':True,'sort':None,'filter':None,'rowObjects':[{'objectId':24,'fieldId':1,'field':'Salesperson'},{'objectId':26,'fieldId':3,'field':'Total Sales','format':'currency $ leading, 2 decimals'}],'source':BOTH},
   'rowOrder':'unsorted relationship and portal: related creation order = ascending record id (derived)',
   'parents':[{'parentId':1,'customer':'Alfreds Futterkiste','childIds':[89,208,283,326]},{'parentId':13,'customer':'Centro comercial Moctezuma','childIds':[220]},
              {'parentId':70,'customer':'Save-a-lot Markets','childIds':[46,84,137,198,267,314,377,424,457],'note':'largest set (9 = visible rows); API continuation needs pageSize < 9, e.g. 4 -> 4/4/1'}],
   'childCountHistogram':C['A3']['childCountHistogram'],'parentsWithNoChildren':[],
   'priorEvidence':'S1 OData expansion of NW_Customers(1) returned [326,283,208,89] under ROWID desc (runs/assess-S1/ASSESSMENT.md)','source':'derived'},
 'Flicks':{'layoutId':115,'portalObjectId':215,'portalOccurrenceId':136,'layoutOccurrenceId':136,'rows':16,'allowDelete':True,
   'status':'not a parent/child case: the portal uses the layout\'s own occurrence (LIBRARY_CODE). FileMaker shows the current found set in such a portal (documented FileMaker 17+ behaviour; not observed here). Out of C1a mandatory cases; render with a capability notice.','source':BOTH},
 'blockers':['B1','B2']}
K['A4']={'criterion':'Value lists, saved-global-dependent relationship, calculated display, tab/panel navigation',
 'valueLists':{
   'Flicks:56 genre_ids':{'objects':[{'layoutId':31,'objectId':19,'binding':'FOCUS::g_wv_demo_genre_id (129/114, global)','display':'popup'}],'source':'field GENRE(485)::ID(6) values, GENRE::name(14) shown',
      'xmlOptions':'PrimaryField show=False, SecondaryField show=True sort=True (show second field only, sort by it)','readerOptions':'reader reports secondFieldId 14 but omits showSecondOnly/sortBySecond (blocker B5)',
      'expectedPairsInOrder':F['A4']['valueList56'],'savedGlobalValue':'GENRE-303185A0-4C08-48BC-95D3-932558B1DF5A (displays "Sci-Fi")','sourceOfPairs':'derived from native-reader GENRE records, ordered by name'},
   'Flicks:1 boolean':{'type':'custom','values':['1'],'objects':[{'layoutId':117,'objectId':17,'display':'checkbox','field':'MOVIE::flag_toWatch'},{'layoutId':115,'objectId':36,'display':'checkbox'},{'layoutId':115,'objectId':203,'display':'checkbox'}],'source':BOTH},
   'Flicks:67 payload_mime':{'type':'custom','values':inv['Flicks']['valueLists'][-1]['values'],'objects':[{'layoutId':115,'objectId':205,'display':'popup'}],'note':'"-" entries are FileMaker separators','source':BOTH},
   'Charts':'no value lists (XML ValueListCatalog absent; reader empty): not applicable'},
 'savedGlobalRelationship':{'file':'Flicks','relationshipId':269,'left':'MOVIE (391)','right':'movie.TITLE~display (393, base TITLE 173)',
   'predicates':['MOVIE::ID(6) = TITLE::id_movie(15)','MOVIE::const_display_gt(21) = TITLE::type(14)'],
   'global':{'field':'MOVIE::const_display_gt','fieldId':21,'kind':'calculation, global storage','formula':'"display"','savedValue':'display','source':BOTH},
   'expected':{'movie661':[1251],'everyMovieHasExactlyOneDisplayTitle':True,'titleTypes':F['titleTypes'],'excludedTitle':'TITLE 33 type "original" matches no movie'},
   'sameTableDistinctOccurrences':'TITLE (488) and movie.TITLE~display (393) share base table 173; layout 117 binds only 393.','source':'derived'},
 'calculatedDisplay':{'file':'Charts','field':'NW SalespersonCustomers::Total Sales (138/3)','formula':'Sum ( NW Line Items::Extended Price )','storage':'unstored','context':'occurrence 138; relationship 3: NW Line Items::Customer(7) = SPC::Customer(2) AND NW Line Items::Salesperson(14) = SPC::Salesperson(1)',
   'shownIn':'layout 45 portal 23 object 26 (currency format)','expected':C['A4']['portalTotals'],'source':'derived: exact decimal sum of stored Extended Price (136/25)'},
 'tabControls':{'file':'Charts','layouts':{str(l['id']):[{'objectId':t['id'],'defaultPanel':t['target'],'panels':[{'objectId':p['id'],'label':p['text']} for p in t['panels']]} for t in l['tabControls']] for l in inv['Charts']['layouts'] if l['tabControls']},
   'note':'8 tab controls, 33 panels (XML TabControl 8 / TabPanel 33). Each panel holds one chart (unavailable in C1a): switching panels is exercisable; panel content shows a capability notice.','Flicks':'no tab or slide controls: not applicable','source':BOTH}}
K['A5']={'criterion':'Sign-out, stale link, wrong credentials, cross-file token, denied/unsupported profile',
 'available':[
  {'case':'wrong credential','file':'Charts','account':'Admin','credential':'any non-blank value','expected':'401, no layout data'},
  {'case':'disabled account','file':'Charts','accountId':1,'privilegeSetId':3,'expected':'deny (inactive; native status, FileMaker reports 210 before the verifier)'},
  {'case':'external accounts','file':'Flicks','accountIds':[27,28,29],'expected':'deny (external authentication unsupported)'},
  {'case':'unsupported record profile','file':'NativeCore','credentialRef':'NativeCore.reader','privilegeSet':'4 OData Reader, key2 10 02','expected':'deny at sign-in (S1 policy unsupported-policy)'},
  {'case':'cross-file credential and view token','files':['Charts','Flicks'],'expected':'Flicks view/session token rejected on Charts and vice versa'},
  {'case':'client channel without fmwebdirect/fmapp','file':'NativeCore','credentialRef':'NativeCore.editor','privilegeSet':'6 OData Editor (55 03; layouts de, scripts d6, value lists d6)','expected':'client admission DENIED (coordinator decision B7): set 6 is an fmodata member but not fmapp/fmwebdirect','note':'replaces the CP0 expectation (admitted, inspect denied); positive coverage of inspect denial for an admitted record-only principal stays NOT ASSESSED (B3)'},
  {'case':'admitted Full Access with no layouts','file':'NativeCore','credentialRef':'NativeCore.admin','privilegeSet':'1 [Full Access] (55 03; k4 df; fmapp member per FileMaker XML)','expected':'client sign-in admitted; catalog lists 0 layouts; inspect refused in C1a'}],
 'notAvailable':'No public file has an enabled non-Full-Access account with a known credential, and no file has custom per-layout or per-field privileges. Restricted-layout/field positive and negative coverage, and inspect denial for an admitted record-only principal, are NOT ASSESSED unless a separate frozen security fixture is authored (blocker B3).'}
K['A6']={'criterion':'Write attempts and unsupported controls refuse; hashes unchanged',
 'controls':[{'file':'Flicks','layoutId':31,'objectId':4,'kind':'web-viewer','name':'wv_main','expected':'unavailable notice (script/bridge driven)'},
   {'file':'Flicks','layoutId':31,'objectIds':[29,31,47,48],'kind':'button','step':'Perform Script','expected':'unavailable notice'},
   {'file':'Flicks','layoutId':115,'objectIds':[211,216,217,220],'kind':'button','steps':['Set Field','Commit Records/Requests','Delete Record/Request','Perform Script'],'expected':'unavailable notice; no write'},
   {'file':'Charts','layoutId':45,'kind':'button','count':3,'expected':'unavailable notice'},
   {'file':'Charts','layoutId':51,'trigger':'OnLayoutEnter -> script 6 "Show House"','expected':'trigger not run; notice that the layout\'s entry script did not run (found set differs from FileMaker)'}],
 'hashes':{'Charts':sha('fixtures/inputs/Charts.fmp12'),'Flicks':sha('fixtures/inputs/Flicks.fmp12')},
 'note':'Compare hosted copies before/after; the S1 harness hash checks apply.'}
K['A7']={'criterion':'Shell theme persists per user without changing native layout themes',
 'nativeThemes':{'Charts':[{'id':1,'name':'Cool Gray (com.filemaker.theme.cool_gray)','layouts':'e.g. 31'},{'id':5,'name':'River (com.filemaker.theme.river)','layouts':'e.g. 45'}],
   'Flicks':[{'id':6,'name':'decon.dark (custom, base enlightened)','layouts':'e.g. 117'},{'id':7,'name':'minimal_developer (custom, base minimalist)'}]},'source':BOTH,
 'note':'Layout theme ids per layout are in docs/client-compatibility.md §2. No native expected value for shell theme beyond file hashes.'}
K['A8']={'criterion':'MCP reads match JSON service; cross-file/expired/unauthorized denied','reuse':['A2.Flicks (Gray/2016 -> [661]; related-title sort)','A3.Charts parents 1, 13, 70 with pageSize 4','A4.valueLists Flicks:56'],'negative':'A5 cases over MCP'}
out['layoutPrivileges']={
 'location':'privilege set node [23,2,5,<setId>], child 9: kv 4 = layouts, kv 17 = scripts, kv 33 = value lists; kv 2 = file-level record access; kv 10 = other options word',
 'observedForms':[
  {'child9.k4':'df','meaning':'Layouts: all modifiable (XML Layouts Create/Edit/Delete)','seenIn':'set 1 [Full Access] in Charts, Flicks, NativeCore, NativeOther','layoutView':'allow (all layouts)','layoutDesignInspect':'allow'},
  {'child9.k4':'de','meaning':'Layouts: all view only (XML Layouts View=ReadOnly)','seenIn':'sets 2,3 in all four files; Flicks set 4; NativeCore/NativeOther sets 4,5,6','layoutView':'allow (all layouts)','layoutDesignInspect':'deny'},
  {'child9.k17':'d7 / d6','meaning':'Scripts all modifiable / all executable-only (XML)','scriptInspect':'d7 allow, d6 deny'},
  {'child9.k33':'d7 / d6','meaning':'Value lists all modifiable / all view only (XML)','valueListInspect':'d7 allow, d6 deny'},
  {'keyDisambiguation':'Flicks set 4 "workgroup" stores k17 d6 and k33 d7; its XML says Scripts View=ReadOnly and ValueLists Create/Edit/Delete. This pins k17 = scripts and k33 = value lists independently of the reader.'},
  {'child9.shape':'exactly kv {4,17,33}, no child nodes, no long values','seenIn':'all 16 sets in the four files'},
  {'manageDatabase':'only set id 1 [Full Access], kv10 9fff, XML manageDatabase=True','schemaInspect':'allow only this exact form'}],
 'unknownForms_deny':['k4 any byte other than df/de (including FileMaker "All no access" and per-layout Custom privileges, never observed)','child 9 missing, with extra keys, child nodes or long values','k17/k33 other bytes','record key 2 other than 55 03 / 10 03, or per-table child 5 (S1 rule unchanged)','manage-database without set id 1 + kv10 9fff','XML Other value is not the raw kv10 word (XML 65535/25348/24577 vs raw 9fff/0304/0001; the XML adds 0x6000), so XML Other values never stand in for bytes'],
 'admissionRuleC1a':'Client layout view for every layout iff ALL hold: (1) privilege set child 9 is present; (2) its kv keys are exactly {4,17,33}; (3) it has no child nodes, long values or segments; (4) k4 is exactly df or de; (5) k17 and k33 are each exactly d6 or d7; (6) S1 record admission: kv2 is exactly 55 03 or 10 03 and there is no per-table child 5; (7) client extension gate: the set is a member of fmwebdirect or fmapp (extended-privilege status 01 01), or the audited devGrantClientToFullAccess override applies to set 1 on a configured public copy. Any other form denies: no layouts are listed and direct layout/view/portal/value-list requests deny. Design inspection is not served in C1a. Implemented in src/auth/presentation-policy.ts (designGrants + presentationAccess).',
 'sets':{f:pset(f+('-reader.fmp12' if f in ('Charts','Flicks') else '-copy.fmp12')) for f in ['Charts','Flicks','NativeCore','NativeOther']},
 'source':'raw bytes: native tree (ops/client-cases/privs.ts); labels: FileMaker XML for Charts/Flicks and fixtures/runs/review-P0/NativeCore-catalog.xml'}
out['blockers']=[
 {'id':'B1','criterion':'A3','what':'No public-file portal has a parent with no related rows. Charts portal 23: all 89 parents have 1-9 children. Flicks portal 215 is a current-table portal, not parent/child.','unblock':'Coordinator decision: author a frozen fixture with such a portal (record data cannot be inserted headlessly, P0 finding) or accept the sub-criterion as NOT ASSESSED.'},
 {'id':'B2','criterion':'A3','what':'Neither portal involves same-table distinct occurrences. Distinct occurrences of one table are exercised only for related fields (Flicks 393 vs 488) and cartesian TOs (SOLUTION/SOLUTION__all, LIBRARY_CODE/LIBRARY_CODE__all).','unblock':'same as B1'},
 {'id':'B3','criterion':'A5 (and C1b inspect denial)','what':'No public file has an enabled non-Full-Access account with a known credential; no custom per-layout/field privileges anywhere; NativeCore/NativeOther have no layouts or records.','unblock':'Separate frozen security fixture via FMUpgradeTool XML authoring (layouts + custom privileges); otherwise NOT ASSESSED.'},
 {'id':'B4','criterion':'all record-level expectations','what':'No FileMaker oracle on this host returns record data, find/sort results or rendered layouts. Expected record values come from the engine reader, the same decoder lineage as the server; find/sort/join/collation semantics are modelled.','unblock':'Isolated FMS 21 or FileMaker Pro oracle (evidence/oracle-manifest.json infeasible_on_this_host_now).'},
 {'id':'B5','criterion':'A4 value list 56','status':'resolved in CP1: src/native/layouts.ts reads flags 00/06 from raw key 2 (docs/client-compatibility.md CP1 outcome)','what':'Reader omits showSecondOnly/sortBySecond for value list 56; FileMaker XML says show only the second field and sort by it.','unblock':'CP1 decodes these flags from raw bytes and compares with the XML; until then list 56 is refused, not shown in a guessed form.'},
 {'id':'B6','criterion':'A1/A4 rendering','status':'resolved in CP1: src/native/layouts.ts accepts only the direct child-141 form; chart child 141 is a chart slot','what':'Reader reports hide conditions on Charts chart objects (layout 15 obj 27, layout 26 obj 46, layout 33 objs 58 and 61) with formula text like "⟨fn:01⟩⟨fn:00⟩..."; FileMaker XML has no hide condition on them. Decoder false positive.','unblock':'CP1 must not use these as hide conditions; verify the kv the reader reads.'},
 {'id':'B7','criterion':'A1-A8 admission','status':'decided 2026-12-11 (docs/CLIENT-PLAN.md, Coordinator decisions after CP0)','what':'Client API and client MCP admit an account only if its set grants fmwebdirect or fmapp, plus S1 record admission and the C1a layout rule; OData keeps requiring fmodata. Charts grants fmwebdirect/fmapp to no set, so Charts Admin needs devGrantClientToFullAccess (separate key, JSON boolean, default off, logged and audited, configured public copies only); devGrantFmodataToFullAccess does not admit a client. Flicks Admin (set 1) is an fmapp member and needs no override.','unblock':'none'}]
out['c1aRequired']={
 'objects':['parts: header, body, footer, top-navigation','field (edit box; checkbox and popup with custom lists 1/67; popup with field list 56 once B5 is resolved)','text labels','rectangle','portal (Charts 23)','tab-control and tab-panel (Charts, 8 controls/33 panels)','table view (Flicks 117, Charts 4)','number format: currency, decimals (Charts 45 obj 26)','hide condition literal True (Flicks 31 objs 23, 24)'],
 'unavailableWithNotice':['chart (50 in Charts)','web viewer (Flicks 31 obj 4)','buttons/script actions','script triggers (Charts 51 OnLayoutEnter; Flicks 117 object triggers)','conditional formatting (Flicks 115 obj 217: Get ( WindowMode ) ≠ 4) until C1b','hide condition with Get ( AccountPrivilegeSetName ) (Flicks 115 obj 217) until supported: suppress content with notice','summary fields (Charts 17/32/42/51) until C1b','current-table portal (Flicks 115 portal 215)'],
 'relationships':['single equi-join (Charts 1)','two-predicate equi-join (Charts 3)','equi-join with saved global calc predicate (Flicks 269)','cartesian join (Flicks 314) for SOLUTION__all::name on layout 117'],
 'calcFunctions':['Sum over a related set, exact decimal (Charts 138/3)'],
 'savedGlobals':['MOVIE::const_display_gt (172/21) = "display"','FOCUS::g_wv_demo_genre_id (129/114) for layout 31 popup'],
 'find':['text equals','text contains / word-start on a related field','number equals','AND of criteria','no-match result'],
 'sort':['text asc/desc (en collation)','number asc/desc','related field (first related record)','record-id tie-break']}
json.dump(out,open('evidence/client-read-cases.json','w'),indent=1,ensure_ascii=False)
print('written')
