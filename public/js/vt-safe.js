// Cross-page view transitions can be cut short by the browser (the window resized, a phone's address bar slid away, a
// second click): the page still changes, but the transition's promises reject and Chrome reports an uncaught error.
// Loaded blocking in <head> on every page so it is listening before pagereveal fires; it only marks those promises handled.
(function () {
  function quiet(e) {
    var t = e && e.viewTransition;
    if (!t) return;
    ["ready", "finished", "updateCallbackDone"].forEach(function (k) { if (t[k] && t[k].catch) t[k].catch(function () {}); });
  }
  addEventListener("pagereveal", quiet);
  addEventListener("pageswap", quiet);
})();

// The site language (public/js/i18n.js), chosen before the first paint so a translated page does not flash English:
// ?lang=<code>, else the saved choice, else the browser's first language. Not English: the page stays hidden until
// i18n.js has applied the dictionary, 1.5 s at most.
(function () {
  try {
    var codes = ["en", "zh", "zh-TW", "ko", "ja", "vi", "ru", "es", "tr", "id"], lang = "", i;
    var q = (new URLSearchParams(location.search).get("lang") || "").toLowerCase();
    for (i = 0; i < codes.length; i++) if (codes[i].toLowerCase() === q) { lang = codes[i]; try { localStorage.setItem("mirai.lang", lang); } catch (e) {} }
    if (!lang) { try { var s = localStorage.getItem("mirai.lang"); if (codes.indexOf(s) >= 0) lang = s; } catch (e) {} }
    if (!lang) {
      var ls = navigator.languages || [navigator.language];
      for (i = 0; i < ls.length && !lang; i++) {
        var t = String(ls[i] || "").toLowerCase(), b = t.split("-")[0];
        if (/^zh-(tw|hk|mo)|^zh-hant/.test(t)) lang = "zh-TW";
        else if (b === "in") lang = "id";
        else if (codes.indexOf(b) >= 0) lang = b;
      }
    }
    lang = lang || "en";
    window.__miraiLang = lang;
    document.documentElement.lang = lang;
    if (lang !== "en" && !/[?&]i18n=collect/.test(location.search)) {
      document.documentElement.style.visibility = "hidden";
      setTimeout(function () { document.documentElement.style.visibility = ""; }, 1500);
    }
  } catch (e) {}
})();
