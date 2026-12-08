import { useState } from "react";
import type { Extraction, ProposalInput } from "@/api/documents";
import { optionalRecord, text } from "@/api/client";
import { displayName } from "@/lib/display-names";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
type Binding = { path: string; label: string };
export function bindingOptions(
  payload: Record<string, unknown>,
  field: string,
): Binding[] {
  const cable = optionalRecord(payload.cable_type),
    options: Binding[] = [];
  const roles: Record<string, string> = {
    insulation_thickness: "insulation",
    metallic_sheath_thickness: "metallic_sheath",
    conductor_screen_thickness: "conductor_screen",
    insulation_screen_thickness: "insulation_screen",
    inner_sheath_thickness: "bedding",
    oversheath_thickness: "oversheath",
  };
  function layers(value: unknown, prefix: string, label: string) {
    if (Array.isArray(value))
      value.forEach((layer, index) => {
        if (optionalRecord(layer).role === roles[field])
          options.push({
            path: prefix + "/" + index + "/thickness",
            label:
              label +
              " · " +
              displayName(text(optionalRecord(layer).role)) +
              "厚度",
          });
      });
  }
  if (Array.isArray(cable.cores))
    cable.cores.forEach((core, index) => {
      if (["conductor_diameter", "r20"].includes(field))
        options.push({
          path: `/cable_type/cores/${index}/conductor/${field === "r20" ? "r20" : "diameter"}`,
          label: `线芯 ${index + 1} · ${displayName(field)}`,
        });
      layers(
        optionalRecord(core).layers,
        `/cable_type/cores/${index}/layers`,
        `线芯 ${index + 1}`,
      );
    });
  layers(cable.common_layers, "/cable_type/common_layers", "公共层");
  return options;
}
export function ProposalForm({
  extraction,
  models,
  busy,
  onSubmit,
  onQueue,
}: {
  extraction: Extraction;
  models: Record<string, unknown>[];
  busy: boolean;
  onSubmit: (body: Omit<ProposalInput, "request_id">) => void;
  onQueue?: (body: Omit<ProposalInput, 'request_id'>) => void;
}) {
  const [target, setTarget] = useState("new"),
    [conductor, setConductor] = useState("copper_bare"),
    [bindings, setBindings] = useState<Record<string, string[]>>({});
  const chosen = models.find((item) => item.id === target),
    payload = optionalRecord(chosen?.payload),
    structured = !!payload.cable_type;
  const adopted =
    extraction.result?.candidates.filter((candidate) =>
      extraction.reviews.some(
        (review) =>
          review.candidate_id === candidate.id && review.action !== "reject",
      ),
    ) || [];
  const fields = [...new Set(adopted.map((item) => item.field))];
  return (
    <form
      className="document-proposal-form"
      aria-label="型号草稿提案"
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const value = (name: string) => String(form.get(name) || "").trim();
        const base = {
          extraction_id: extraction.id,
          expected_review_revision: extraction.revision,
          version: value("version"),
        };
        const submit = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'queue' ? onQueue! : onSubmit;
        submit(
          target === "new"
            ? {
                ...base,
                new_model: {
                  name: value("name"),
                  manufacturer: value("manufacturer"),
                  designation: extraction.result!.model.designation,
                  u0_v: Number(value("u0")) * 1000,
                  voltage_v: Number(value("voltage")) * 1000,
                  cores: Number(value("cores")),
                  area_m2: Number(value("area")) * 1e-6,
                  conductor: value("conductor") as "copper_bare",
                  identity_reference: value("identity"),
                },
              }
            : {
                ...base,
                target_model_id: target,
                expected_model_sha256: text(chosen?.digest),
                field_bindings: bindings,
              },
        );
      }}
    >
      <h2>生成型号草稿提案</h2>
      <fieldset disabled={busy}>
        <div data-request-path="/target_model_id">
          <Select
            label="目标型号"
            value={target}
            disabled={busy}
            onChange={(nextTarget) => {
              setTarget(nextTarget);
              setBindings({});
            }}
            options={[
              { value: "new", label: "新建型号", group: "创建方式" },
              ...models.map((item) => ({
                value: text(item.id),
                label: `${text(optionalRecord(item.payload).name)} · ${text(optionalRecord(item.payload).version)}`,
                group: "已有型号版本",
              })),
            ]}
          />
        </div>
        {target === "new" && (
          <fieldset data-request-path="/new_model" tabIndex={-1}>
            <div className="document-form-grid">
              <Field>
                <FieldLabel htmlFor="proposal-model-name">型号名称</FieldLabel>
                <Input
                  id="proposal-model-name"
                  name="name"
                  data-request-path="/new_model/name"
                  required
                  maxLength={120}
                  defaultValue={
                    extraction.result?.model.designation +
                    " " +
                    extraction.result?.model.specification
                  }
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="proposal-manufacturer">厂家</FieldLabel>
                <Input id="proposal-manufacturer" name="manufacturer" data-request-path="/new_model/manufacturer" required maxLength={120} />
              </Field>
              <Field>
                <FieldLabel htmlFor="proposal-u0">相对地电压（kV）</FieldLabel>
                <Input
                  id="proposal-u0"
                  name="u0"
                  data-request-path="/new_model/u0_v"
                  type="number"
                  min="0.001"
                  step="any"
                  required
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="proposal-voltage">额定电压（kV）</FieldLabel>
                <Input
                  id="proposal-voltage"
                  name="voltage"
                  data-request-path="/new_model/voltage_v"
                  type="number"
                  min="0.001"
                  step="any"
                  required
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="proposal-cores">芯数</FieldLabel>
                <Input
                  id="proposal-cores"
                  name="cores"
                  data-request-path="/new_model/cores"
                  type="number"
                  min="1"
                  max="100"
                  step="1"
                  required
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="proposal-area">每芯截面（mm²）</FieldLabel>
                <Input
                  id="proposal-area"
                  name="area"
                  data-request-path="/new_model/area_m2"
                  type="number"
                  min="0.001"
                  max="10000"
                  step="any"
                  required
                />
              </Field>
              <div data-request-path="/new_model/conductor">
                <input type="hidden" name="conductor" value={conductor} />
                <Select
                  label="导体材料"
                  value={conductor}
                  disabled={busy}
                  onChange={setConductor}
                  options={[
                    { value: "copper_bare", label: "裸铜", group: "导体金属" },
                    { value: "copper_coated", label: "镀层铜", group: "导体金属" },
                    { value: "aluminium", label: "铝", group: "导体金属" },
                  ]}
                />
              </div>
            </div>
            <Field>
              <FieldLabel htmlFor="proposal-identity">身份信息原文依据</FieldLabel>
              <Textarea
                id="proposal-identity"
                name="identity"
                data-request-path="/new_model/identity_reference"
                aria-label="身份信息原文依据"
                rows={2}
                maxLength={2000}
                required
                placeholder="厂家、型号、电压、芯数与导体材料所在页及原文"
              />
            </Field>
          </fieldset>
        )}
        {structured &&
          fields.map((field) => (
            <fieldset key={field} data-request-path={'/field_bindings/' + field.replaceAll('~', '~0').replaceAll('/', '~1')} tabIndex={-1}>
              <legend>{displayName(field)} · 写入位置</legend>
              {bindingOptions(payload, field).map((option) => (
                <Field orientation="horizontal" className="document-checkbox" key={option.path}>
                  <Checkbox
                    id={`binding-${field}-${option.path}`}
                    checked={(bindings[field] || []).includes(option.path)}
                    onCheckedChange={(checked) =>
                      setBindings((current) => ({
                        ...current,
                        [field]: checked === true
                          ? [...(current[field] || []), option.path]
                          : (current[field] || []).filter(
                              (path) => path !== option.path,
                            ),
                      }))
                    }
                  />
                  <FieldLabel htmlFor={`binding-${field}-${option.path}`}>{option.label}</FieldLabel>
                </Field>
              ))}
              {!bindingOptions(payload, field).length && (
                <FieldError className="field-error">
                  当前结构没有对应位置，请返回核对并拒绝此项，或新建公开规格草稿。
                </FieldError>
              )}
            </fieldset>
          ))}
        <Field>
          <FieldLabel htmlFor="proposal-version">新版本名称</FieldLabel>
          <Input
            id="proposal-version"
            name="version"
            data-request-path="/version"
            required
            maxLength={32}
            placeholder="厂家资料核对稿"
          />
        </Field>
        <Button
          type="submit"
          variant="primary"
          loading={busy}
          disabled={
            structured && fields.some((field) => !bindings[field]?.length)
          }
        >
          生成提案
        </Button>
        {onQueue && target === 'new' && <Button type="submit" name="mode" value="queue" disabled={busy}>加入多规格批量</Button>}
      </fieldset>
    </form>
  );
}
