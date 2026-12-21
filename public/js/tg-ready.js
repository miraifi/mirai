// Runs inside Telegram only (loaded by tg-boot.js). The app routes by the URL hash, so Telegram's launch parameters are
// replaced by the section asked for: a link with startapp=compute (or /app?tab=compute) opens #compute, borrow-25754
// opens #borrow/25754. Telegram's script has already kept the parameters it needs.
(function () {
  var W = window.Telegram && window.Telegram.WebApp;
  if (!W) return;
  document.documentElement.classList.add("in-tg");
  try { W.ready(); W.expand(); W.setHeaderColor("#0b0b0c"); W.setBackgroundColor("#0b0b0c"); } catch (e) {}
  var start = (W.initDataUnsafe && W.initDataUnsafe.start_param) || new URLSearchParams(location.search).get("tab") || "";
  var tab = /^[a-z]{2,12}(-\d{1,9})?$/.test(start) ? start.replace("-", "/") : "";
  history.replaceState(null, "", location.pathname + (tab ? "#" + tab : ""));
})();
