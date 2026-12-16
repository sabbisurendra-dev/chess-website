import { redirect } from "next/navigation";

export default function TacticsRedirectPage() {
  redirect("/practice?tab=tactics");
}
