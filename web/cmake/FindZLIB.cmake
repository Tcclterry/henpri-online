# Emscripten ships zlib as a built-in port rather than a CMake package.
# artemis-compat calls find_package(ZLIB REQUIRED); satisfy that interface and
# let emcc fetch/build the port with the standard USE_ZLIB flag.
set(ZLIB_FOUND TRUE)
set(ZLIB_INCLUDE_DIRS "")
set(ZLIB_LIBRARIES ZLIB::ZLIB)
if(NOT TARGET ZLIB::ZLIB)
    add_library(ZLIB::ZLIB INTERFACE IMPORTED)
    set_target_properties(ZLIB::ZLIB PROPERTIES
        INTERFACE_COMPILE_OPTIONS "-sUSE_ZLIB=1"
        INTERFACE_LINK_OPTIONS "-sUSE_ZLIB=1"
    )
endif()
