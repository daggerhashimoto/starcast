import { type ReactNode, useState } from "react";
import { loopbackOrigin, TOOLS, type Tool } from "../lib/selection.js";
import { CodeBlock } from "./CodeBlock.js";
import { Command } from "./Command.js";
import { ACTIVATE_CLI, BUILD_CLI, CLI_VERSION, commandsFor, exportProofCommand, initWallet, type Language, proxyCommand, RESTORE, RUN, SDK_PINS, sdkSnippet, UNINSTALL } from "./commands.js";
import { CopyValue, Notice } from "./ui.js";
import { Icon } from "./StarcastIcon.js";

export function ToolInstructions({ client, port, model, primarySeller, selectionId, limit, issue, proof, openGuide }: {
  client: Tool; port: number; model?: string; selectionId?: string; limit?: number; issue: ReactNode; proof: ReactNode;
  primarySeller?: string;
  openGuide: (guide: "Diagnose" | "Tool keys") => void;
}) {
  const commands = commandsFor(client, port);
  const [language, setLanguage] = useState<Language>("TypeScript");
  const sdk = client === "openai" || client === "anthropic";
  const manual = client === "cursor";
  const setup = JSON.stringify([client, port, model, selectionId]);
  return <>
    <li>
      <h2>Start your local proxy</h2>
      <p>Save <code>starcast-selection.json</code> in a private folder outside your repository. Open a terminal there.</p>
      <details className="flags">
        <summary>Install the CLI from source and set up a wallet <Icon name="down" size={14} /></summary>
        <p>In a POSIX shell, open the root of a trusted Starcast checkout. Use Node.js 22.13 or newer in the 22.x series, or Node.js 24 or later.
          The installer leaves global npm packages and shell files unchanged.</p>
        <Command value={BUILD_CLI} label="install CLI" />
        <p>Run this in each terminal. Check the path and version <code>starcast {CLI_VERSION}</code> before using a wallet.
          If the folder exists, reuse that copy or change the path in the install, activation and removal commands.</p>
        <Command value={ACTIVATE_CLI} label="select CLI" />
        <p>Return to the private folder. <strong>Skip this if you have a CLI wallet.</strong> This creates a Testnet account,
          deposits up to 5 test USDC and approves the payment contract.</p>
        <Command value={initWallet(port)} label="initialize Testnet wallet" />
      </details>
      <Command value={proxyCommand(port)} label="start proxy" />
      <p className="developer-note">Leave this terminal open. The CLI wallet and key stay on your machine, separate from your browser wallet.</p>
      <details className="flags">
        <summary>Port, privacy and receipts <Icon name="down" size={14} /></summary>
        <p>If the port is busy, change it above and rerun setup. Download a fresh profile after changing clients or terms.</p>
        <p>The proxy masks known secrets and encrypts saved receipts. To save only metadata,
          use <code>--evidence metadata</code> and skip the signed test.</p>
      </details>
    </li>
    <li>
      <h2>Check access without spending</h2>
      <p>Open a second terminal in the same folder. Use the same CLI to check the port, wallet, budget and sellers.</p>
      <Command value={commands.diagnose} label="diagnose" />
      <Command value={commands.preview} label="preview access" />
      <details className="flags" key={setup}>
        <summary>Create a key for {TOOLS[client].name} <Icon name="down" size={14} /></summary>
        <p>Fix any errors first. Each key can spend up to its limits. Keep <code>agent.key</code> on this machine.
          Setup creates a separate file and keeps your editor settings.</p>
        {sdk && <p>The launcher uses the Node SDK installed in your project. The tested package is <code>{SDK_PINS[client].TypeScript}</code>.</p>}
        {issue}
        <Command value={commands.inspectKey} label="check key" />
        <Command value={commands.setup} label="set up client" />
      </details>
      <div className="developer-links">
        <button type="button" className="text-link" onClick={() => openGuide("Diagnose")}>Read a diagnostic report</button>
        <button type="button" className="text-link" onClick={() => openGuide("Tool keys")}>Set tighter key limits</button>
      </div>
    </li>
    <li>
      <h2>Preview a test request</h2>
      <p>Review the sample prompt, maximum cost and any extra USDC the test could reserve. The preview sends nothing to the model.</p>
      <Command value={commands.test} label="preview test" />
      <details className="flags" key={setup}>
        <summary>Run a paid test and export receipts <Icon name="down" size={14} /></summary>
        <p>Review the preview before approving. Approval expires in five minutes. A tool test can bill two requests.
          Make sure your rate limit allows both this minute and keep the key free during the test.</p>
        <Command value={commands.test + " --approve"} label="approve test" />
        <p>Import the JSON in the browser that created the profile. Keep it private. It contains signed receipts and request and reply hashes.</p>
        {selectionId && <>
          <p>Export receipts for this profile and client, including other requests made with them.</p>
          <Command value={exportProofCommand(client, selectionId)} label="export evidence" />
        </>}
        <p>For just the test window, run <code>umask 077</code> and use the <code>inspect</code> command from the
          approved test result. Append <code>&gt; starcast-receipts.json</code> to save the file for import.</p>
      </details>
      {proof}
    </li>
    <li>
      <h2>Use {TOOLS[client].name}</h2>
      <p>{manual ? "Print the settings, then enter them in the app." : sdk || client === "curl"
        ? "This lists local model options. Pipe in a prompt with --send to make a paid request."
        : "Start the client with your model and key. Its requests can spend from your CLI wallet."}</p>
      <Command value={RUN} label="run client" />
      {(client === "codex" || client === "claude-code") && <>
        <p className="developer-note">{client === "codex"
          ? "This launch turns off hosted search, reasoning summaries and extra agents."
          : "This launch uses bare mode with your output limit. It skips automatic discovery of local extensions."}
          {" "}Tool definitions, instructions and earlier messages count toward the request limit.</p>
        <details className="flags">
          <summary>Client test results <Icon name="down" size={14} /></summary>
          <p><strong>{client === "codex" ? "Codex 0.180.0" : "Claude Code 2.1.358"}</strong> · macOS · command line</p>
          <p>{client === "codex" ? "Codex read the goal of an empty test thread." : "Claude Code read a temporary text file."}
            {" "}The test verified two bills using a simulated seller and ledger.</p>
          <p>Reproduce with <code>npm run test:agents</code> in <code>cli/</code>. Test your installed version and seller separately.</p>
        </details>
      </>}
      {manual && <>
        <p className="developer-note">We tested the API’s streaming and tool calls. Check your version of Cursor separately.</p>
        <Notice tone="warning">Manual setup only. Cloud features may send data or the key elsewhere and may be unable to reach this machine. Keep the proxy private.</Notice>
        <dl className="data-list cursor-config">
          <div><dt>Base URL</dt><dd><CopyValue value={loopbackOrigin(port) + "/v1"} label="Base URL" full /></dd></div>
          <div><dt>Model name</dt><dd>{model ? <CopyValue value={model} label="Model name" full /> : "Choose a compatible offer"}</dd></div>
          {primarySeller && <div><dt>Seller tied to this key</dt><dd><CopyValue value={primarySeller} label="Primary seller ID" full /></dd></div>}
          <div><dt>API key</dt><dd>Only use this key locally with a client you trust.</dd></div>
        </dl>
      </>}
      {sdk && model && limit && <details className="flags">
        <summary>Application code <Icon name="down" size={14} /></summary>
        <p>This sends a paid request. Run it locally with your SDK installed. Never bundle your key in a website.</p>
        <div className="segmented" role="group" aria-label="SDK language">
          {(["TypeScript", "Python"] as const).map(item => <button type="button" key={item}
            aria-pressed={item === language} onClick={() => setLanguage(item)}>{item}</button>)}
        </div>
        <div className="sdk-evidence">
          <p><strong>Tested locally</strong> · <code>{SDK_PINS[client][language]}</code> · {language === "TypeScript" ? "Node 22.22.3" : "Python 3.12.12"}</p>
          <p>The example, streamed tool call, follow-up and token counts passed with a simulated seller and ledger.
            Reproduce with <code>npm run test:clients</code> in <code>cli/</code>. Test your own seller and setup separately.</p>
        </div>
        <CodeBlock language={language.toLowerCase()} value={sdkSnippet(client, language, model, limit, port)} />
      </details>}
      <details className="flags">
        <summary>Revoke access or undo setup <Icon name="down" size={14} /></summary>
        <p>Stop the client, then <button type="button" className="text-link" onClick={() => openGuide("Tool keys")}>revoke its key</button>.
          Restore removes the generated file or restores its backup. Pay sellers and close any open channels before removing the CLI.</p>
        <Command value={RESTORE} />
        <p>If you used this guide’s installer, run from the repository root. This leaves wallet and history files in place.
          Close the terminal to restore its previous search path.</p>
        <Command value={UNINSTALL} label="remove isolated CLI" />
      </details>
    </li>
  </>;
}
