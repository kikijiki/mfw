/**
 * Node refs live in `@mfw/core/node-ref` so the client and the server read one
 * grammar (`chatAsk.about` is validated with the very same function). This
 * file keeps the app's historical import path.
 */
export {
	ABOUT_KINDS,
	describeNodeRef,
	formatNodeRef,
	isAboutRef,
	isNodeRef,
	NODE_KINDS,
	type NodeKind,
	type NodeRef,
	nodeRef,
	type ParsedNodeRef,
	parseAboutRef,
	parseNodeRef,
	taskIdOf,
} from "@mfw/core/node-ref";
