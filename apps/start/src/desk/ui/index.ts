/** The desk's primitives. Import from here; the files are an implementation detail. */
export {
	Button,
	type ButtonProps,
	IconButton,
	type IconButtonProps,
} from "./Button";
export {
	Chip,
	type ChipProps,
	CLAIM_CLASSES,
	CLAIM_MARK,
	type ClaimClass,
	ClaimSpan,
} from "./Chip";
export {
	Checkbox,
	Input,
	type InputProps,
	Segmented,
	Select,
	type SelectOption,
	type SelectProps,
	Switch,
	Textarea,
	type TextareaProps,
} from "./Form";
export { Cost, RelativeTime } from "./Format";
export { Menu, type MenuItem } from "./Menu";
export { Note, type NoteKind, NoteSlip, Receipt } from "./Note";
export { type Anchorable, Peek } from "./Peek";
export { Confirm, Sheet, SheetActions } from "./Sheet";
export { Empty, ErrorLine, Loading } from "./States";
export { Chalk, Paper } from "./Surface";
export { type TabItem, TabPanel, Tabs } from "./Tabs";
export { Tip } from "./Tip";
