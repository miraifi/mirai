// Phone wallets through WalletConnect, for pages with no wallet of their own: a phone browser, Telegram's in-app
// browser and the MIRAI Mini App inside Telegram. Shared by the app (app-core.js) and the site (site.js). The bundle
// (public/vendor/wc/, built by tools/wc-build) loads only when someone picks it or comes back to a WalletConnect
// session. It hands back a normal EIP-1193 provider: the phone wallet signs every step; nothing here holds keys.
const S = window.SITE || {};
export const WC_NAME = "WalletConnect";
const PROJECT_ID = "4fa17764c8762c6d6daab3e30aff69b1";   // public id of MIRAI's WalletConnect (Reown) project
export const WC_ICON = '<svg viewBox="0 0 40 40" width="20" height="20" aria-hidden="true"><rect width="40" height="40" rx="10" fill="#3b99fc"/><path d="M12.2 15.3c4.3-4.2 11.3-4.2 15.6 0l.5.5c.2.2.2.6 0 .8l-1.8 1.7c-.1.1-.3.1-.4 0l-.7-.7c-3-2.9-7.9-2.9-10.9 0l-.8.7c-.1.1-.3.1-.4 0l-1.8-1.7c-.2-.2-.2-.6 0-.8l.7-.5Zm19.3 3.6 1.6 1.5c.2.2.2.6 0 .8l-7.1 7c-.2.2-.6.2-.8 0l-5-4.9c-.1-.1-.1-.1-.2 0l-5 4.9c-.2.2-.6.2-.8 0l-7.1-7c-.2-.2-.2-.6 0-.8l1.6-1.5c.2-.2.6-.2.8 0l5 4.9c.1.1.1.1.2 0l5-4.9c.2-.2.6-.2.8 0l5 4.9c.1.1.1.1.2 0l5-4.9c.2-.2.6-.2.8 0Z" fill="#fff"/></svg>';
export const inTelegram = () => Boolean(window.Telegram?.WebApp?.initData || window.TelegramWebviewProxy || window.TelegramWebviewProxyProto);

const opts = () => ({ projectId: PROJECT_ID, chainId: Number(S.chainId), rpc: S.walletRpc, accent: "#d8c08a" });
let mod = null;
const load = () => (mod ||= import("/vendor/wc/walletconnect.js").catch((e) => { mod = null; throw e; }));

export async function connectWC() { return (await load()).connect(opts()); }
export async function restoreWC() { try { return await (await load()).restore(opts()); } catch { return null; } }
export async function disconnectWC() { if (mod) await (await load()).disconnect(opts()); }
