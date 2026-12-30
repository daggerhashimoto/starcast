/** Shape of a Testnet 'diagnose --profile ... --client curl' snapshot.
 * Private and free-form fields include sentinels so accidental reflection fails loudly. */
export function diagnosticFixture(model: string, port: number) {
  const root = `http://127.0.0.1:${port}`;
  return {
    schema: "starcast-diagnose-v1", network: "stellar-testnet", version: "0.1.0", node: "22.22.3",
    no_spend: true, verified_client: false, client: "curl", protocol: "openai-chat", detected_version: "private-version",
    ok: false, tool_key_checked: true, ready_for_planned_workload: false,
    proxy: {
      port, root, running: true, base_url: root + "/v1", endpoint: root + "/v1/chat/completions",
      authentication: "tool", encryption: "required", strict: true, secrets: "mask", mode: "cheapest", buyer_gateway: false,
    },
    policy: { policy_version: 1, model, max_turn_stroops: "100000", daily_budget_stroops: "1000000",
      max_output_tokens: 512, max_input_nusd_per_token: 90, max_output_nusd_per_token: 250 },
    directory: { inspected: 3, eligible: 1, exclusions: { seller: 2 },
      coverage: { status: "complete", fetched_at_unix: 1798400000, generated_at_unix: 1798400000, total: 3, received: 3, rejected: 0 } },
    wallet: { signer_location: "cli_wallet", address: "private-address", approved: true, available_stroops: "50000000", locked_stroops: "0" },
    offers: [{ model, seller: "private-seller" }],
    budgets: [{ tool: "private-id", project: "private-project", label: "private-label", client: "curl", workload_fits: false }],
    last_verified: { request_id: "private-id", at_ms: 1798400000000, client: "curl" },
    issues: [{ code: "budget_blocked", remedy: "private-remedy <button>Approve</button>" }],
  };
}
