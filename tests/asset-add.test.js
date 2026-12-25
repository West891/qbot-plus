const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "../main/loadpage.js"), "utf8");
const snippet = source.slice(
  source.indexOf("function isAssetAddCandidate("),
  source.indexOf("function findAssetSelectPlusButton()")
);

function button(text, aria = "") {
  return {
    textContent: text,
    getAttribute: (name) => name === "aria-label" ? aria : null,
    getBoundingClientRect: () => ({ top: 55, left: 74, right: 105, width: 31, height: 32 }),
    querySelector: () => null,
  };
}

const deposit = button("Deposit", "Add funds");
const plus = button("+");
const context = {
  QbotDom: { isVisible: () => true },
  innerWidth: 1040,
  document: {
    getElementById: () => null,
    querySelectorAll: (selector) => selector.includes(".OK1xf button") ? [deposit, plus] : [],
  },
};
vm.runInNewContext(snippet, context);
assert.equal(context.findAssetSelectPlusButtonRaw(), plus);
context.document.querySelectorAll = (selector) => selector.includes(".OK1xf button") ? [deposit] : [];
assert.equal(context.findAssetSelectPlusButtonRaw(), null);
context.document.querySelectorAll = (selector) => selector === "button, [role='button']" ? [deposit, plus] : [];
assert.equal(context.findAssetSelectPlusButtonRaw(), plus);
const plusIcon = { closest: () => null, parentElement: plus };
context.document.querySelectorAll = (selector) => selector.startsWith("svg.icon-plus, use") ? [plusIcon] : [];
assert.equal(context.findAssetSelectPlusButtonRaw(), plus);
console.log("asset-add checks passed");
