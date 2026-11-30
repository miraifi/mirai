// A stand-in for @coinbase/agentkit 0.10.4 with the two pieces the provider touches, reproduced from its published
// behaviour: ActionProvider (name, actionProviders, getActions, supportsNetwork) and AgentKit.getActions, which asks
// each provider supportsNetwork(walletProvider.getNetwork()) and then getActions(walletProvider).
export class ActionProvider {
  constructor(name, actionProviders) { this.name = name; this.actionProviders = actionProviders; }
  getActions() { return []; }
}
export class AgentKit {
  constructor({ walletProvider, actionProviders }) { this.walletProvider = walletProvider; this.actionProviders = actionProviders; }
  getActions() {
    const out = [];
    for (const p of this.actionProviders) if (p.supportsNetwork(this.walletProvider.getNetwork())) out.push(...p.getActions(this.walletProvider));
    return out;
  }
}
