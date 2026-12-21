// The MIRAI Mini App: when Telegram opens /app it adds its launch parameters to the URL hash (#tgWebAppData=…). Only
// then is Telegram's own script loaded (self-hosted, /vendor/telegram-web-app.js), followed by tg-ready.js, which sizes
// the app to the screen and swaps those parameters for the app's own #section. Anywhere else this file does nothing.
if (/(^#|&)tgWebApp/.test(location.hash)) document.write('<script src="/vendor/telegram-web-app.js"><\/script><script src="/js/tg-ready.js"><\/script>');
