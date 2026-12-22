// Lets web.cpp compile natively for tests: page callbacks become plain functions the test defines.
#pragma once
#define EMSCRIPTEN_KEEPALIVE
#define EM_JS(ret, name, params, ...) ret name params;
