#!/usr/bin/env node

const { buildMacosSwiftBinary } = require("./lib/build-macos-swift-binary");

buildMacosSwiftBinary({
  label: "click-listener",
  sourceName: "macos-click-listener.swift",
  binaryName: "macos-click-listener",
});
