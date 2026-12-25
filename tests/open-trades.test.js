const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "../main/dom-resolver.js"), "utf8");
const healerSource = fs.readFileSync(path.join(__dirname, "../main/dom-healer.js"), "utf8");

function element(text, options = {}) {
  return {
    textContent: text,
    childElementCount: 0,
    isConnected: true,
    parentElement: options.parent || null,
    classList: { contains: (name) => (options.classes || []).includes(name) },
    getBoundingClientRect: () => ({ width: options.hidden ? 0 : 20, height: 20, left: options.left ?? 900, right: (options.left ?? 900) + 20, top: 400, bottom: 420 }),
    querySelector: (selector) => options.children?.[selector] || null,
    querySelectorAll: () => options.descendants || [],
  };
}

function resolve({ block, badges = [], otherNumbers = [], profit = [], manualBadge, headings = [] } = {}) {
  const document = {
    querySelector(selector) {
      return selector === "#manual-counter" ? manualBadge : null;
    },
    querySelectorAll(selector) {
      if (selector.startsWith("div.Ih8nc")) return block ? [block] : [];
      if (selector === "div.xdogH") return [];
      if (selector === "div, span, button") return headings;
      if (selector.includes("Pdqth")) return profit;
      if (selector === "div, span") return otherNumbers;
      if (["div.XWEvH", ".XWEvH", "div.fs593", ".TU4aa"].includes(selector)) return badges;
      return [];
    },
  };
  const context = {
    document,
    localStorage: {
      getItem: (key) => key === "qbot_dom_picks" && manualBadge
        ? JSON.stringify({ openTradesCount: { selector: "#manual-counter", confirmed: true, source: "pick" } })
        : null,
    },
    getComputedStyle: () => ({ visibility: "visible", display: "block", opacity: "1" }),
    innerWidth: 1200,
  };
  context.window = context;
  vm.runInNewContext(source, context);
  if (manualBadge) vm.runInNewContext(healerSource, context);
  return context.QbotDom;
}

const otherNumber = element("10");
assert.equal(resolve({ otherNumbers: [otherNumber] }).getOpenTradesCount(), null);
assert.equal(resolve({ profit: [element("+12.50$")] }).hasOpenTradesPreventingNewDeal(), false);

const broadParent = element("Trades 1 investment 10");
const unrelatedBadge = element("10", { parent: broadParent });
assert.equal(resolve({ badges: [unrelatedBadge] }).hasOpenTradesPreventingNewDeal(), false);

for (const count of [0, 1]) {
  const heading = element("Trades");
  const badge = element(String(count));
  const block = element(`Trades${count}`, {
    children: { ":scope > div:not(.fs593)": heading, ":scope > div.fs593": badge },
  });
  const dom = resolve({ block });
  assert.equal(dom.getOpenTradesCount(), count);
  assert.equal(dom.hasOpenTradesPreventingNewDeal(), count > 0);
}

const builtin = element("1");
const block = element("Trades1", {
  children: { ":scope > div:not(.fs593)": element("Trades"), ":scope > div.fs593": builtin },
});
assert.equal(resolve({ block, manualBadge: element("0") }).getOpenTradesCount(), 0);

const currentBadge = element("0", { left: 935 });
const currentRow = element("Trades0", { descendants: [currentBadge] });
const currentHeading = element("Trades", { parent: currentRow });
assert.equal(resolve({ headings: [currentHeading] }).getOpenTradesCount(), 0);

const label = element("Сделки1");
assert.equal(resolve({ badges: [element("1", { parent: label })] }).hasOpenTradesPreventingNewDeal(), true);
assert.equal(resolve({ badges: [element("1", { parent: label, hidden: true })] }).hasOpenTradesPreventingNewDeal(), false);
console.log("open-trades checks passed");
