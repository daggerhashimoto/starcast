"""Exercise the Messages SSE stream and an inert tool continuation."""

import json


def verify(client, reply):
    assert reply.content[0].text == "ready"
    assert reply.stop_reason == "end_turn"
    assert (reply.usage.input_tokens, reply.usage.output_tokens) == (10, 5)

    messages = [{"role": "user", "content": "Call echo."}]
    echo = {
        "name": "echo",
        "input_schema": {
            "type": "object",
            "properties": {"word": {"type": "string"}},
            "required": ["word"],
        },
    }
    call_id = name = args = text = ""
    for tool in (True, False):
        stream = client.messages.create(
            model=reply.model,
            messages=messages,
            max_tokens=64,
            stream=True,
            tools=[echo],
            tool_choice={"type": "tool", "name": "echo"} if tool else {"type": "none"},
        )
        started = metered = stopped = False
        for event in stream:
            assert not stopped
            if event.type == "message_start":
                assert event.message.model == reply.model
                started = True
            if event.type == "content_block_start" and event.content_block.type == "tool_use":
                assert tool and not call_id
                call_id, name = event.content_block.id, event.content_block.name
            if event.type == "content_block_delta":
                if event.delta.type == "input_json_delta":
                    args += event.delta.partial_json
                if event.delta.type == "text_delta":
                    text += event.delta.text
            if event.type == "message_delta":
                assert event.delta.stop_reason == ("tool_use" if tool else "end_turn")
                assert (event.usage.input_tokens, event.usage.output_tokens) == (10, 5)
                metered = True
            if event.type == "message_stop":
                assert started and metered
                stopped = True
        assert stopped
        if tool:
            assert (call_id, name, json.loads(args)) == ("call_1", "echo", {"word": "ready"})
            call = {"type": "tool_use", "id": call_id, "name": name, "input": json.loads(args)}
            result = {"type": "tool_result", "tool_use_id": call_id, "content": "ready"}
            messages.extend([
                {"role": "assistant", "content": [call]},
                {"role": "user", "content": [result]},
            ])
    assert text == "ready"
