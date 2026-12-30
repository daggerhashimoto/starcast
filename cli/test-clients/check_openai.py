"""Continue with the same client and reply as the published web example."""

import json


def verify(client, reply):
    assert reply.choices[0].message.content == "ready"
    assert reply.choices[0].finish_reason == "stop"
    assert (reply.usage.prompt_tokens, reply.usage.completion_tokens) == (10, 5)

    messages = [{"role": "user", "content": "Call echo."}]
    echo = {
        "name": "echo",
        "parameters": {
            "type": "object",
            "properties": {"word": {"type": "string"}},
            "required": ["word"],
        },
    }
    call_id = name = args = text = ""
    for tool in (True, False):
        stream = client.chat.completions.create(
            model=reply.model,
            messages=messages,
            max_tokens=64,
            stream=True,
            stream_options={"include_usage": True},
            tools=[{"type": "function", "function": echo}],
            tool_choice={"type": "function", "function": {"name": "echo"}} if tool else "none",
        )
        ended = metered = False
        for part in stream:
            assert part.model == reply.model and not metered
            if part.usage:
                assert ended and not part.choices
                assert (part.usage.prompt_tokens, part.usage.completion_tokens, part.usage.total_tokens) == (10, 5, 15)
                metered = True
                continue
            choice = part.choices[0]
            text += choice.delta.content or ""
            for call in choice.delta.tool_calls or []:
                assert tool and call.index == 0
                call_id += call.id or ""
                if call.function:
                    name += call.function.name or ""
                    args += call.function.arguments or ""
            if choice.finish_reason:
                assert choice.finish_reason == ("tool_calls" if tool else "stop")
                ended = True
        assert ended and metered
        if tool:
            assert (call_id, name, json.loads(args)) == ("call_1", "echo", {"word": "ready"})
            function = {"name": name, "arguments": args}
            call = {"type": "function", "id": call_id, "function": function}
            messages.extend([
                {"role": "assistant", "tool_calls": [call]},
                {"role": "tool", "tool_call_id": call_id, "content": "ready"},
            ])
    assert text == "ready"
