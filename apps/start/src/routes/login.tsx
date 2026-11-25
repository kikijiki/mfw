import { createFileRoute } from "@tanstack/react-router";
import { LoginPage } from "~/desk/shell/scaffold/login";

export const Route = createFileRoute("/login")({
	head: () => ({ meta: [{ title: "Sign in - mfw" }] }),
	component: LoginPage,
});
