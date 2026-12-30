import { TOOLS, type Tool } from "../lib/selection.js";
import { Command } from "./Command.js";
import { gatewayCommands } from "./commands.js";
import { Icon } from "./StarcastIcon.js";
import { Notice } from "./ui.js";

export function DeveloperGateway({ client, port }: { client: Tool; port: number }) {
  const commands = gatewayCommands(client, port);
  return <section className="developer-section" aria-labelledby="gateway-title">
    <h2 id="gateway-title">Run a team gateway</h2>
    <p>The gateway pays for team requests from a dedicated Testnet wallet.</p>
    <Notice tone="warning">Run the gateway on localhost. Only the operator should have shell access to its files.</Notice>
    <details className="flags">
      <summary>Create a gateway wallet <Icon name="down" size={14} /></summary>
      <p>Use a separate OS account and private folder. Install the Starcast CLI from source. Remove personal wallet and
        contract overrides, then copy only the profile JSON. This creates a wallet in a new folder.</p>
      <Command value={commands.init} label="initialize gateway" />
      <p>Stop the service before making a private backup. Confirm funding with the operator.
        Each run of <code>gateway fund</code> makes another deposit. Check the balance and contract approval before starting.</p>
      <Command value={commands.status} label="gateway vault status" />
    </details>
    <details className="flags">
      <summary>Set a project limit and start <Icon name="down" size={14} /></summary>
      <p>In this example Alex owns the build project, capped at 0.01 USDC (100,000 stroops) per day.
        Members can’t sign Stellar transactions or withdraw funds. Keep invitations and member files private.</p>
      <Command value={commands.create} label="create example workspace" />
      <Command value={commands.accept} label="accept owner invitation" />
      <p>Check the chosen profile and port. Leave this terminal running.</p>
      <Command value={commands.start} label="start gateway" />
    </details>
    <details className="flags">
      <summary>Issue {TOOLS[client].name} access <Icon name="down" size={14} /></summary>
      <p>Open a second operator terminal in the same folder. Check which sellers qualify and why others don’t.</p>
      <Command value={commands.preview} label="preview gateway access" />
      <p>Confirm the project, owner and budget before creating a key. Share it privately with the intended job only.</p>
      <Command value={commands.issue} label="issue project key" />
      <p>For remote jobs use authenticated TLS on a private network. Forward the loopback Host and Authorization headers.
        Allow only required inference endpoints. Disable request logging, caching and automatic retries.
        Isolate <code>/v1/workspace/</code> on a separate management path.</p>
    </details>
    <details className="flags">
      <summary>Invite members and review activity <Icon name="down" size={14} /></summary>
      <p>Owners manage members and project keys. Developers can create their own keys. Finance can set budgets
        up to the operator’s limit. Support staff and analysts see only the metadata their roles allow.</p>
      <Command value={commands.members} label="review workspace members" />
      <Command value={commands.invite} label="invite example developer" />
      <p>Send the invitation through a private channel. It expires in 24 hours.
        The member accepts or declines through the protected workspace API.</p>
      <Command value={commands.tools} label="list project tools" />
      <Command value={commands.activity} label="export project activity" />
      <Command value={commands.audit} label="audit project" />
    </details>
    <details className="flags">
      <summary>Lower the project budget <Icon name="down" size={14} /></summary>
      <p>Review the daily limit and pending holds first. Here, Alex lowers the project budget from 0.01 to 0.005 USDC
        per UTC day. This limit applies only to this project.</p>
      <Command value={commands.budget} label="lower example budget" />
    </details>
    <details className="flags">
      <summary>Remove a member <Icon name="down" size={14} /></summary>
      <p>Check the name first. Removing Pat also revokes Pat’s keys. Existing bills and holds remain.
        When removing the last owner, transfer ownership with <code>--transfer-to</code>.</p>
      <Command value={commands.remove} label="remove example member" />
    </details>
  </section>;
}
