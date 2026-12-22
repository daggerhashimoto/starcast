"""Write web/src/next/sim/catalog.json from the relay's own model catalog.

Prices are what Starcast charges: the provider's list price times the relay's margin, rounded up to
$0.10 per 1M tokens, because the relay bills whole units of $0.0000001 per token. Nothing bills for
cached text yet, so that price is left exact.
Run from ml/ with its virtual environment: python ../web/scripts/next_catalog.py
"""

import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "ml"))
import bedrock_catalog as catalog  # noqa: E402

NAMES = {
    "gpt-oss-120b": "GPT-OSS 120B",
    "qwen3-coder-480b": "Qwen3 Coder 480B",
    "qwen3-235b": "Qwen3 235B",
    "glm-5": "GLM-5",
    "glm-4.7-flash": "GLM-4.7 Flash",
    "kimi-k2.5": "Kimi K2.5",
    "minimax-m2.5": "MiniMax M2.5",
    "devstral-2-123b": "Devstral 2 123B",
    "nemotron-super-3-120b": "Nemotron Super 3",
    "nova-lite": "Nova Lite",
    "nova-2-lite": "Nova 2 Lite",
    "nova-pro": "Nova Pro",
    "nova-micro": "Nova Micro",
    "pixtral-large": "Pixtral Large",
    "claude-opus-4-6": "Claude Opus 4.6",
    "claude-sonnet-4-6": "Claude Sonnet 4.6",
    "claude-haiku-4-5": "Claude Haiku 4.5",
    "gpt-6.2-sol": "GPT-6.2 Sol",
    "gpt-6.3-astra": "GPT-6.3 Astra",
    "gpt-6-luna": "GPT-6 Luna",
    "claude-sonnet-5.5": "Claude Sonnet 5.5",
    "claude-opus-5.5": "Claude Opus 5.5",
    "claude-haiku-5.5": "Claude Haiku 5.5",
    "claude-fable-5.2": "Claude Fable 5.2",
    "grok-4.7": "Grok 4.7",
    "deepseek-flash": "DeepSeek Flash",
    "deepseek-v4-pro": "DeepSeek V4 Pro",
    "gemini-4-neon": "Gemini 4 Neon",
    "gemini-4-carbon": "Gemini 4 Carbon",
    "gemini-4-hydrogen": "Gemini 4 Hydrogen",
}


def row(spec):
    item = spec.to_public_dict(None, "eu-north-1")

    def charged(value):
        return None if value is None else round(value * item["margin_multiplier"], 6)

    return {
        "id": item["id"],
        "name": NAMES[item["id"]],
        "maker": item["provider"],
        "input": item["input_price_per_token_stroops"] / 10,
        "output": item["output_price_per_token_stroops"] / 10,
        "cached": charged(item["cache_read_usd_per_1m"]),
        "cacheMin": item["cache_min_tokens"],
        "context": item["max_context_tokens"],
        "maxOutput": item["max_output_tokens"],
        "thinks": item["supports_reasoning_effort"],
    }


rows = [row(m) for m in catalog.DEFAULT_EU_NORTH_1_MODELS]
rows += [row(m) for group in catalog.DIRECT_PROVIDER_CATALOGS.values() for m in group]
target = ROOT / "web/src/next/sim/catalog.json"
target.write_text("[\n" + ",\n".join("  " + json.dumps(r) for r in rows) + "\n]\n")
print(f"{len(rows)} models written")
