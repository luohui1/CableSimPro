"use client";
// BuzzForm registry field adapted to the host's Radix Select.
import { useDataField, useFieldOptions, type SelectField as SelectFieldDef } from '@buildnbuzz/form-react';
import { FieldDescription } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
export function SelectField() {
  const { fieldApi, field, label, description, isDisabled, isReadOnly, isInvalid, errors, handleBlur } = useDataField<SelectFieldDef>();
  const { options, isLoading } = useFieldOptions(field.options);
  const hostError = typeof field.meta?.error === 'string' ? field.meta.error : '';
  const labelText = typeof label === 'string' ? label : '参数';
  return <div data-field={fieldApi.name} data-field-path={String(field.meta?.path || '')} data-wide-label={labelText.length > 8 ? 'true' : undefined} title={typeof description === 'string' && description ? description : undefined}>
    <Select label={labelText} value={typeof fieldApi.state.value === 'string' ? fieldApi.state.value : ''}
      options={options.map(option => ({ value: option.value, label: String(option.label), disabled: option.disabled, group: labelText || '选项' }))}
      disabled={isDisabled || isReadOnly} loading={isLoading}
      error={hostError || (isInvalid ? errors.map(error => typeof error === 'string' ? error : error.message).join('；') : undefined)}
      onChange={value => { fieldApi.handleChange(value); handleBlur(); }} />
    {description && <FieldDescription>{description}</FieldDescription>}
  </div>;
}
