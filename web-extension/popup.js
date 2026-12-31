"use strict";

const DEFAULTS = {
  premiumBranding: true,
  adblock: true,
  autoSkip: true,
  autoMaxQuality: true,
  sponsorBlock: true,
  backgroundPlay: true,
  pipButton: true,
  hideShorts: false,
  blockedCount: 0,
};

const KEYS = [
  "premiumBranding",
  "adblock",
  "autoSkip",
  "autoMaxQuality",
  "sponsorBlock",
  "backgroundPlay",
  "pipButton",
  "hideShorts",
];

const countEl = document.getElementById("blockedCount");
const statusPill = document.getElementById("statusPill");
const statusText = document.getElementById("statusText");
const toastMsg = document.getElementById("toastMsg");
let toastTimer = null;

function formatCount(n) {
  return Number(n || 0).toLocaleString("en-US");
}

function updateRowVisual(key, isOn) {
  const row = document.querySelector(`.control-row[data-key="${key}"]`);
  if (row) row.classList.toggle("is-on", !!isOn);
}

function updateStatus(adblockOn) {
  statusPill.classList.toggle("paused", !adblockOn);
  statusText.textContent = adblockOn ? "Active" : "Paused";
}

function flashToast(msg) {
  toastMsg.textContent = msg;
  toastMsg.classList.add("saved");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastMsg.classList.remove("saved");
    toastMsg.textContent = "Áp dụng tức thì trên tab YouTube";
  }, 1800);
}

function render(data) {
  countEl.textContent = formatCount(data.blockedCount);
  for (const k of KEYS) {
    const el = document.getElementById(k);
    if (!el) continue;
    el.checked = !!data[k];
    updateRowVisual(k, el.checked);
  }
  updateStatus(!!data.adblock);
}

chrome.storage.local.get(DEFAULTS, (res) => render(res || DEFAULTS));

for (const k of KEYS) {
  const el = document.getElementById(k);
  if (!el) continue;
  el.addEventListener("change", () => {
    const checked = el.checked;
    updateRowVisual(k, checked);
    if (k === "adblock") updateStatus(checked);
    chrome.storage.local.set({ [k]: checked }, () => {
      flashToast("Đã lưu · F5 tab nếu cần");
    });
  });
}

document.getElementById("resetBtn").addEventListener("click", () => {
  chrome.storage.local.set({ blockedCount: 0 }, () => {
    countEl.textContent = "0";
    flashToast("Đã đặt lại bộ đếm");
  });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.blockedCount) {
    countEl.textContent = formatCount(changes.blockedCount.newValue);
  }
  for (const k of KEYS) {
    if (changes[k]) {
      const el = document.getElementById(k);
      if (el) el.checked = !!changes[k].newValue;
      updateRowVisual(k, !!changes[k].newValue);
      if (k === "adblock") updateStatus(!!changes[k].newValue);
    }
  }
});
