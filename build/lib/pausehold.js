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
var pausehold_exports = {};
__export(pausehold_exports, {
  applyPauseHold: () => applyPauseHold,
  holdAfterCommand: () => holdAfterCommand
});
module.exports = __toCommonJS(pausehold_exports);
function holdAfterCommand(cmd, s, hold, positionTicks) {
  var _a, _b;
  const itemId = (_a = s.NowPlayingItem) == null ? void 0 : _a.Id;
  if (s.Client !== "DLNA" || !itemId) {
    return void 0;
  }
  switch (cmd) {
    case "Pause":
      return hold != null ? hold : { itemId, positionTicks };
    case "PlayPause":
      return hold || ((_b = s.PlayState) == null ? void 0 : _b.IsPaused) === true ? void 0 : { itemId, positionTicks };
    case "Seek":
    case "FastForward":
    case "Rewind":
      return hold;
    default:
      return void 0;
  }
}
function applyPauseHold(s, hold) {
  var _a;
  if (((_a = s.NowPlayingItem) == null ? void 0 : _a.Id) !== hold.itemId) {
    return void 0;
  }
  return { ...s, PlayState: { ...s.PlayState, IsPaused: true, PositionTicks: hold.positionTicks } };
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  applyPauseHold,
  holdAfterCommand
});
//# sourceMappingURL=pausehold.js.map
