cmake_minimum_required(VERSION 3.22.1)
project(wave_engine CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# Oboe comes from the com.google.oboe:oboe AAR via prefab (see app/build.gradle.kts).
find_package(oboe REQUIRED CONFIG)

add_library(wave_engine SHARED wave_engine.cpp jni_bridge.cpp)
target_compile_options(wave_engine PRIVATE -Wall -Wextra -O2 -ffast-math)
target_link_libraries(wave_engine oboe::oboe android log)
