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
