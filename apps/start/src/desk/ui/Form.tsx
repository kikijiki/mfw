import { Check, Minus } from "lucide-react";
import {
	Checkbox as CheckboxPrimitive,
	Switch as SwitchPrimitive,
	ToggleGroup,
} from "radix-ui";
import {
	type ComponentPropsWithoutRef,
	forwardRef,
	type ReactNode,
	useId,
} from "react";
import { cx } from "./cx";

interface FieldProps {
	/** Visible, above the control. Without it the control needs its own `aria-label`. */
	label?: string;
	hint?: string;
	/** What is wrong, in words; marks the control invalid. */
	error?: string;
}

/** Wires the label, hint and error to one control. */
function useField(
	{ label, hint, error }: FieldProps,
	given: { id?: string; "aria-describedby"?: string },
) {
	const auto = useId();
	const id = given.id ?? auto;
	const hintId = hint ? `${id}-hint` : undefined;
	const errorId = error ? `${id}-error` : undefined;
	const describedBy =
		[given["aria-describedby"], hintId, errorId].filter(Boolean).join(" ") ||
		undefined;
	return {
		id,
		hintId,
		errorId,
		control: {
			id,
			"aria-describedby": describedBy,
			"aria-invalid": error ? (true as const) : undefined,
		},
		label,
		hint,
		error,
	};
}

function FieldFrame({
	field,
	variant,
	children,
}: {
	field: ReturnType<typeof useField>;
	variant?: string;
	children: ReactNode;
}) {
	return (
		<div className="dk-field" data-variant={variant}>
			{field.label ? (
				<label className="dk-field__label" htmlFor={field.id}>
					{field.label}
				</label>
			) : null}
			{children}
			{field.hint ? (
				<small id={field.hintId} className="dk-field__hint">
					{field.hint}
				</small>
			) : null}
			{field.error ? (
				<small id={field.errorId} className="dk-field__error" role="alert">
					{field.error}
				</small>
			) : null}
		</div>
	);
}

export interface InputProps
	extends Omit<ComponentPropsWithoutRef<"input">, "size">,
		FieldProps {
	/** `find` is an underline-only field for filtering what is on the screen. */
	variant?: "box" | "find";
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
	{ label, hint, error, variant = "box", className, ...props },
	ref,
) {
	const field = useField({ label, hint, error }, props);
	return (
		<FieldFrame field={field} variant={variant}>
			<input
				ref={ref}
				className={cx("dk-input", className)}
				data-variant={variant}
				{...props}
				{...field.control}
			/>
		</FieldFrame>
	);
});

export interface TextareaProps
	extends ComponentPropsWithoutRef<"textarea">,
		FieldProps {}

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(
	function Textarea(
		{ label, hint, error, className, rows = 3, ...props },
		ref,
	) {
		const field = useField({ label, hint, error }, props);
		return (
			<FieldFrame field={field}>
				<textarea
					ref={ref}
					rows={rows}
					className={cx("dk-input", className)}
					{...props}
					{...field.control}
				/>
			</FieldFrame>
		);
	},
);

export interface SelectOption {
	value: string;
	label: string;
	disabled?: boolean;
}

export interface SelectProps
	extends Omit<ComponentPropsWithoutRef<"select">, "children">,
		FieldProps {
	options: readonly SelectOption[];
	/** A first, empty choice ("Choose one"); omit when a value is always set. */
	placeholder?: string;
}

/**
 * A native `<select>` in the pill look: every browser and phone gives it the
 * right keyboard, picker and screen-reader behaviour, which no custom listbox
 * matches.
 */
export const Select = forwardRef<HTMLSelectElement, SelectProps>(
	function Select(
		{ label, hint, error, options, placeholder, className, ...props },
		ref,
	) {
		const field = useField({ label, hint, error }, props);
		return (
			<FieldFrame field={field}>
				<span className="dk-selectwrap">
					<select
						ref={ref}
						className={cx("dk-select", className)}
						{...props}
						{...field.control}
					>
						{placeholder !== undefined ? (
							<option value="">{placeholder}</option>
						) : null}
						{options.map((o) => (
							<option key={o.value} value={o.value} disabled={o.disabled}>
								{o.label}
							</option>
						))}
					</select>
				</span>
			</FieldFrame>
		);
	},
);

/**
 * A switch that says "on" or "off" in words (the state is never the knob's
 * position or colour alone). `label` names it; it is a `role="switch"` button,
 * so Space and Enter flip it.
 */
export function Switch({
	label,
	checked,
	onCheckedChange,
	disabled,
	id,
	hint,
}: {
	label: string;
	checked: boolean;
	onCheckedChange: (checked: boolean) => void;
	disabled?: boolean;
	id?: string;
	hint?: string;
}) {
	const auto = useId();
	const base = id ?? auto;
	return (
		<div className="dk-switchrow">
			<span>
				<span id={`${base}-label`}>{label}</span>
				{hint ? (
					<small
						id={`${base}-hint`}
						className="dk-field__hint"
						style={{ display: "block" }}
					>
						{hint}
					</small>
				) : null}
			</span>
			<SwitchPrimitive.Root
				id={base}
				className="dk-toggle"
				checked={checked}
				onCheckedChange={onCheckedChange}
				disabled={disabled}
				aria-labelledby={`${base}-label`}
				aria-describedby={hint ? `${base}-hint` : undefined}
			>
				<span className="dk-toggle__knob" aria-hidden="true">
					<SwitchPrimitive.Thumb className="dk-toggle__thumb" />
				</span>
				<span className="dk-toggle__word" aria-hidden="true">
					{checked ? "on" : "off"}
				</span>
			</SwitchPrimitive.Root>
		</div>
	);
}

/** A checkbox with its label; `"indeterminate"` is a partly chosen group. */
export function Checkbox({
	label,
	checked,
	onCheckedChange,
	disabled,
	id,
}: {
	label: string;
	checked: boolean | "indeterminate";
	onCheckedChange: (checked: boolean) => void;
	disabled?: boolean;
	id?: string;
}) {
	const auto = useId();
	const base = id ?? auto;
	return (
		<div className="dk-checkrow">
			<CheckboxPrimitive.Root
				id={base}
				className="dk-check"
				checked={checked}
				onCheckedChange={(v) => onCheckedChange(v === true)}
				disabled={disabled}
			>
				<CheckboxPrimitive.Indicator>
					{checked === "indeterminate" ? (
						<Minus aria-hidden="true" />
					) : (
						<Check aria-hidden="true" />
					)}
				</CheckboxPrimitive.Indicator>
			</CheckboxPrimitive.Root>
			<label htmlFor={base}>{label}</label>
		</div>
	);
}

/**
 * The lens: two to five VIEWS OF THE SAME THING ("By status" / "The route").
 * Never navigation between things; that is `Tabs`. A radio group: arrows move
 * and choose, and one option is always chosen.
 */
export function Segmented({
	label,
	value,
	options,
	onValueChange,
}: {
	label: string;
	value: string;
	options: readonly { value: string; label: string }[];
	onValueChange: (value: string) => void;
}) {
	return (
		<ToggleGroup.Root
			type="single"
			className="dk-seg"
			aria-label={label}
			value={value}
			// Clicking the chosen option would deselect it: ignore the empty value.
			onValueChange={(v) => {
				if (v) onValueChange(v);
			}}
		>
			{options.map((o) => (
				<ToggleGroup.Item key={o.value} value={o.value}>
					{o.label}
				</ToggleGroup.Item>
			))}
		</ToggleGroup.Root>
	);
}
