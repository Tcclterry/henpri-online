cmake_minimum_required(VERSION 3.20)
project(henpri_web LANGUAGES C CXX)

if(NOT EMSCRIPTEN)
    message(FATAL_ERROR "This project must be configured with the Emscripten toolchain")
endif()

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)
# Native libstdc++/libc++ pull the C library names into std:: through
# <stdlib.h>; Emscripten's libc++ only does so when <cstdlib> is included.
# The upstream engine relies on the former in several translation units.
set(CMAKE_CXX_FLAGS "${CMAKE_CXX_FLAGS} -include cstdlib")
list(PREPEND CMAKE_MODULE_PATH "${CMAKE_CURRENT_SOURCE_DIR}/cmake")

# Emscripten provides GLES2/EGL headers and maps them to WebGL2.  The engine
# expects a target name here; it deliberately skips ANGLE discovery when
# ARTC_GLES_TARGET is set.
add_library(webgl INTERFACE)
set(ARTC_GLES_TARGET webgl CACHE STRING "" FORCE)
set(ARTC_GRAPHICS_BACKEND GLES CACHE STRING "" FORCE)
set(ARTC_AUDIO_BACKEND WEB CACHE STRING "" FORCE)
set(ARTC_ENABLE_FFMPEG OFF CACHE BOOL "" FORCE)
set(ARTC_BUILD_CLI OFF CACHE BOOL "" FORCE)
set(ARTC_BUILD_JNI OFF CACHE BOOL "" FORCE)
set(ARTC_BUILD_TESTS OFF CACHE BOOL "" FORCE)
set(ARTC_BUILD_MAC_HOST OFF CACHE BOOL "" FORCE)

add_subdirectory(../engine engine-build)

# Compile/link flags for the whole WebAssembly program.
add_compile_options(-fexceptions)
add_link_options(
    -fexceptions
    -sMODULARIZE=1
    -sEXPORT_NAME=HenpriModule
    -sENVIRONMENT=worker
    -sALLOW_MEMORY_GROWTH=1
    -sINITIAL_MEMORY=134217728
    -sMAXIMUM_MEMORY=2147483648
    -sSTACK_SIZE=1048576
    -sFORCE_FILESYSTEM=1
    -sUSE_ZLIB=1
    -sMIN_WEBGL_VERSION=2
    -sMAX_WEBGL_VERSION=2
    # The legacy event-target resolver is the only one that maps the C string
    # "#canvas" to Module.canvas in a worker without PTHREADS/OFFSCREEN support.
    -sDISABLE_DEPRECATED_FIND_EVENT_TARGET_BEHAVIOR=0
    -sFULL_ES2=1
    -sASSERTIONS=1
    -sNO_EXIT_RUNTIME=1
    -sEXPORTED_FUNCTIONS=_web_start,_web_frame,_web_push_key,_web_key_up_all,_web_pointer_move,_web_pointer_down,_web_pointer_up,_web_set_fullscreen,_web_set_paused,_web_shutdown,_web_debug_text,_web_debug_script,_web_debug_scenario,_web_debug_hit,_web_debug_layers,_web_debug_perf,_web_debug_install_probes,_web_debug_probe_log,_web_unlock_routes,_web_reset_legacy_auto_unlocks,_web_debug_fastforward,_web_debug_skip,_web_debug_read_state,_web_prefetch_step
    -sEXPORTED_RUNTIME_METHODS=FS,WORKERFS,IDBFS,ccall,cwrap,stringToUTF8,lengthBytesUTF8,UTF8ToString,HEAPU8,HEAP16
    -lworkerfs.js
    -lidbfs.js
)

add_executable(henpri_web
    web_main.cpp
)

set_target_properties(henpri_web PROPERTIES
    OUTPUT_NAME "henpri"
    SUFFIX ".js"
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/site"
)

target_compile_options(henpri_web PRIVATE
    -O1
    -g
    -Wall
    -Wextra
    -Wno-unused-parameter
)
target_link_options(henpri_web PRIVATE
    -O1
    -g
)
target_link_libraries(henpri_web PRIVATE artemis::core)
