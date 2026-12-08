import { mountChat } from "./chat.js";

const TOKEN = document.querySelector('meta[name="pi-canvas-host-token"]').content;
// This page serves both the standalone/direct visit and the pop-out window (window.open
// always sets window.opener on the window it opens, unless noopener was passed, which the
// drawer's pop-out button does not use).
const isPopout = !!window.opener;

mountChat({
	root: document.getElementById("chat-root"),
	// The page's own directory: the origin root on the chat port, /chat through the supervisor.
	baseUrl: new URL(".", location.href).href,
	token: TOKEN,
	isPopout,
	footerEl: document.getElementById("footer-status"),
});
