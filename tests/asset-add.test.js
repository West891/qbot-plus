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
  };
}

const deposit = button("Deposit", "Add funds");
const plus = button("+");
const context = {
  QbotDom: { isVisible: () => true },
  document: {
    querySelectorAll: (selector) => selector.includes(".OK1xf button") ? [deposit, plus] : [],
  },
};
vm.runInNewContext(snippet, context);
assert.equal(context.findAssetSelectPlusButtonRaw(), plus);
context.document.querySelectorAll = () => [deposit];
assert.equal(context.findAssetSelectPlusButtonRaw(), null);
console.log("asset-add checks passed");
