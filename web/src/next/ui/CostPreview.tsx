import { estimate, model, usd, type Units } from "../sim";

export interface CostPreviewProps {
  modelId: string;
  prompt: string;
  /** Tokens from earlier in the conversation that get sent again. */
  context?: number;
  maxOutput: number;
  /** What is left in the budget. */
  left: Units;
}
/** What this message costs to read, and the most the reply can cost, before you send it. */
export function CostPreview({ modelId, prompt, context, maxOutput }: CostPreviewProps) {
  const e = estimate(model(modelId), { prompt, context, maxOutput });
  return (
    <span>
      {usd(e.reading)} to read, up to {usd(e.writing)} to answer
    </span>
  );
}
