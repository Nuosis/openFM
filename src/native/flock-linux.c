#define NAPI_VERSION 8
#include <errno.h>
#include <node_api.h>
#include <stdio.h>
#include <string.h>
#include <sys/file.h>

static napi_value FlockExclusiveNonBlocking(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  napi_status status = napi_get_cb_info(env, info, &argc, args, NULL, NULL);
  if (status != napi_ok || argc < 1) {
    napi_throw_type_error(env, "ERR_INVALID_ARG_TYPE", "fd argument is required");
    return NULL;
  }

  napi_valuetype valuetype;
  if (napi_typeof(env, args[0], &valuetype) != napi_ok || valuetype != napi_number) {
    napi_throw_type_error(env, "ERR_INVALID_ARG_TYPE", "fd must be a non-negative integer");
    return NULL;
  }

  int32_t fd = -1;
  if (napi_get_value_int32(env, args[0], &fd) != napi_ok || fd < 0) {
    napi_throw_range_error(env, "ERR_OUT_OF_RANGE", "fd must be a non-negative integer");
    return NULL;
  }

  int rc;
  do {
    rc = flock(fd, LOCK_EX | LOCK_NB);
  } while (rc == -1 && errno == EINTR);

  if (rc == 0) {
    napi_value undef;
    napi_get_undefined(env, &undef);
    return undef;
  }

  int err = errno;
  const char* code = "EIO";
  char code_buf[32];
  if (err == EWOULDBLOCK || err == EAGAIN) {
    code = "EAGAIN";
  } else if (err == EBADF) {
    code = "EBADF";
  } else if (err == EINVAL) {
    code = "EINVAL";
  } else if (err == ENOLCK) {
    code = "ENOLCK";
  } else {
    snprintf(code_buf, sizeof(code_buf), "ERRNO_%d", err);
    code = code_buf;
  }

  napi_throw_error(env, code, strerror(err));
  return NULL;
}

static napi_value Init(napi_env env, napi_value exports) {
  napi_value fn;
  if (napi_create_function(env, "flockExclusiveNonBlocking", NAPI_AUTO_LENGTH, FlockExclusiveNonBlocking, NULL, &fn) != napi_ok) {
    return NULL;
  }
  if (napi_set_named_property(env, exports, "flockExclusiveNonBlocking", fn) != napi_ok) {
    return NULL;
  }
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
