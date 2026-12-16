import { redirect } from "next/navigation";

export default function EndgamesRedirectPage() {
  redirect("/practice?tab=endgames");
}
