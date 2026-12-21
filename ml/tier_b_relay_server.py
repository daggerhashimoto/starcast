#!/usr/bin/env python3
"""Starcast Tier B (`UNVERIFIED_RELAY`) multi-provider MPP streaming relay launcher.

Alias entrypoint for `bedrock_relay_server.py` that serves any combination of:
  - Direct first-party frontier lab APIs (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`,
    `XAI_API_KEY`, `DEEPSEEK_API_KEY`, `GEMINI_API_KEY`)
  - Custom self-hosted OpenAI-compatible GPU endpoints (`STARCAST_CUSTOM_OPENAI_BASE_URL` +
    `STARCAST_CUSTOM_OPENAI_MODELS`)
  - Amazon Bedrock ConverseStream (`STARCAST_BEDROCK_ENABLED=1` or default when no direct keys set)

All configured models share the same Stellar Protocol 30 MPP payment channels and Unified Vault
leases.
"""

from __future__ import annotations

from bedrock_relay_server import app, main  # noqa: F401

if __name__ == "__main__":
    main()
