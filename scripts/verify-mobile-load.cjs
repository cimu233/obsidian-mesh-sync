const fs = require("node:fs");
const vm = require("node:vm");

const loaded = [];
class Plugin {}
class PluginSettingTab {}
class Setting {}
class ItemView {}
class WorkspaceLeaf {}
class Modal {}
class FuzzySuggestModal {}
class TFolder {}
const obsidian = {
  Plugin,
  PluginSettingTab,
  Setting,
  ItemView,
  WorkspaceLeaf,
  Modal,
  FuzzySuggestModal,
  TFolder,
  Notice: class {},
  Platform: { isDesktopApp: false, isMobile: true },
  normalizePath: (value) => value
};
const sandbox = {
  module: { exports: {} },
  exports: {},
  console,
  crypto: globalThis.crypto,
  TextEncoder,
  TextDecoder,
  Uint8Array,
  ArrayBuffer,
  Map,
  Set,
  Promise,
  atob,
  btoa,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  require(name) {
    loaded.push(name);
    if (name === "obsidian") return obsidian;
    throw new Error(`Mobile plugin load touched desktop module: ${name}`);
  }
};

vm.runInNewContext(fs.readFileSync("main.js", "utf8"), sandbox, { filename: "main.js" });
if (loaded.some((name) => name !== "obsidian")) process.exitCode = 1;
console.log(JSON.stringify({ mobileLoad: "ok", requiredAtLoad: loaded }));
