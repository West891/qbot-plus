const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "../main/dom-resolver.js"), "utf8");
function rect(left, top, width, height) {
  return { left, top, width, height, right: left + width, bottom: top + height };
}
function node(text, box) {
  return {
    textContent: text,
    childElementCount: 0,
    isConnected: true,
    classList: { contains: () => false },
    getBoundingClientRect: () => box,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
}

const container = node("EUR/JPY (OTC)GBP/NZD (OTC)", rect(70, 45, 300, 55));
const names = ["EUR/JPY (OTC)", "GBP/NZD (OTC)"];
const tabs = names.map((name, i) => {
  const tab = node(name + "92%", rect(80 + i * 145, 55, 135, 38));
  const leaf = node(name, rect(95 + i * 145, 66, 95, 14));
  leaf.parentElement = tab;
  tab.parentElement = container;
  tab.querySelectorAll = (selector) => selector === "div, span" ? [leaf] : [];
  return { tab, leaf };
});
container.querySelectorAll = (selector) => selector === "div, span" ? tabs.map((item) => item.leaf) : [];
container.contains = (target) => tabs.some((item) => item.tab === target || item.leaf === target);

const document = {
  body: node("", rect(0, 0, 1040, 900)),
  getElementById: () => node("", rect(865, 300, 160, 90)),
  querySelectorAll: (selector) => selector === "div, span" ? tabs.map((item) => item.leaf) : [],
};
const context = {
  document,
  innerWidth: 1040,
  localStorage: { getItem: () => null },
  getComputedStyle: () => ({ visibility: "visible", display: "block", opacity: "1" }),
};
context.window = context;
vm.runInNewContext(source, context);
const found = context.QbotDom.collectPairTabs();
assert.deepEqual(Array.from(found, (tab) => context.QbotDom.getPairTabName(tab)), names);
assert.equal(context.QbotDom.raw.findPairTabsContainerRaw(), container);
const manualContainer = node("CAD/JPY (OTC)", rect(70, 45, 180, 55));
const manualTab = node("CAD/JPY (OTC) 85%", rect(80, 55, 135, 38));
const manualLeaf = node("CAD/JPY (OTC)", rect(95, 66, 95, 14));
manualLeaf.parentElement = manualTab;
manualTab.parentElement = manualContainer;
manualTab.querySelectorAll = (selector) => selector === "div, span" ? [manualLeaf] : [];
manualContainer.querySelectorAll = (selector) => selector === "div, span" ? [manualLeaf] : [];
context.QbotHeal = { settle: () => manualContainer };
assert.deepEqual(Array.from(context.QbotDom.collectPairTabs(), (tab) => context.QbotDom.getPairTabName(tab)), ["CAD/JPY (OTC)"]);
console.log("pair-tabs checks passed");
