import { CopyButton } from "../../components/Controls";

/** How a tool would point at one budget. The address is real. Keys for each agent are planned. */
export function Connect({ name }: { name: string }) {
  const slug =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "agent";
  const address = "http://127.0.0.1:8080/v1";
  return (
    <div className="nx-bud-connect">
      <pre tabIndex={0} aria-label="Example settings">
        <span># Example. This key doesn’t exist yet.</span>
        {"\n"}OPENAI_BASE_URL=<b>{address}</b>
        {"\n"}OPENAI_API_KEY=<b>{`<key-for-${slug}>`}</b>
      </pre>
      <CopyButton value={address} label="Copy the address" showLabel />
      <p>
        Most tools that work with OpenAI let you change these two settings. The address is the one
        Starcast uses on your own computer. A key for each agent is planned, not live: today that
        address has one budget for everything that uses it.
      </p>
    </div>
  );
}
