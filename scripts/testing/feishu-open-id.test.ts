import { expect, it } from "vitest";
import { openIdDispatcher } from "../feishu-open-id.ts";

it("prints the current app's private-chat sender ID without accepting bot or group events or exposing message content", async () => {
  const captured: string[] = [];
  const dispatcher = openIdDispatcher(id => captured.push(id));
  const emit = (open_id: string, sender_type = "user", chat_type = "p2p") => dispatcher.invoke({
    schema: "2.0", header: { event_type: "im.message.receive_v1" }, event: {
      sender: { sender_type, sender_id: { open_id } }, message: { chat_type, content: "private message must not be logged" },
    },
  }, { needCheck: false });
  await emit("ou_current_app");
  await emit("ou_bot", "app");
  await emit("ou_group_user", "user", "group");
  await emit("invalid");
  expect(captured).toEqual(["ou_current_app"]);
});
