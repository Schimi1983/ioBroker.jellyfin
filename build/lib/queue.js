"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
var queue_exports = {};
__export(queue_exports, {
  playSteps: () => playSteps,
  shuffled: () => shuffled
});
module.exports = __toCommonJS(queue_exports);
var import_api = require("./api");
function shuffled(list, random = Math.random) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
function playSteps(ids, shuffle, random = Math.random) {
  if (ids.length === 0) {
    return [];
  }
  if (ids.length <= import_api.MAX_IDS_PER_REQUEST) {
    return [{ command: shuffle ? "PlayShuffle" : "PlayNow", ids: [...ids] }];
  }
  const list = shuffle ? shuffled(ids, random) : [...ids];
  const steps = [];
  for (let i = 0; i < list.length; i += import_api.MAX_IDS_PER_REQUEST) {
    steps.push({ command: i === 0 ? "PlayNow" : "PlayLast", ids: list.slice(i, i + import_api.MAX_IDS_PER_REQUEST) });
  }
  return steps;
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  playSteps,
  shuffled
});
//# sourceMappingURL=queue.js.map
