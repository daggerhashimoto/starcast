import { model, models, type Model } from "../sim";

export interface ModelPickerProps {
  value: string;
  onChange: (id: string) => void;
  /** Defaults to every model. */
  options?: Model[];
  label?: string;
  disabled?: boolean;
}
/** One button showing the model's name. Opens a searchable list with prices. */
export function ModelPicker({ value, onChange, options = models, label = "Model", disabled }: ModelPickerProps) {
  return (
    <select aria-label={label} value={model(value).id} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
      {options.map((m) => (
        <option key={m.id} value={m.id}>
          {m.name}
        </option>
      ))}
    </select>
  );
}
