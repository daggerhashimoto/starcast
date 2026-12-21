import { Sheet } from "../../components/Controls";
import { useReply } from "../sim";

/** Lets you pick what a receipt shows, then copy its link. Opened from chat and from the home demo. */
export function ShareReceipt({ replyId, onClose }: { replyId: string; onClose: () => void }) {
  const reply = useReply(replyId);
  return (
    <Sheet title="Share receipt" compact onClose={onClose}>
      {reply?.id}
    </Sheet>
  );
}
