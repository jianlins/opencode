import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Dialog, DialogBody, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { Field } from "@opencode/ui/field"
import { TextInput } from "@opencode/ui/text-input"
import { createSignal, Show, type Component } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { useServerSDK } from "@/runtime/server/client"
import { formatServerError } from "@/runtime/server/errors"
import { StepActions } from "@/providers/connect/step-actions"
import { showToast } from "@/shell/notifications/toast"

const idPattern = /^[a-z0-9][a-z0-9_-]*$/

const slug = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")

export const DialogCustomProvider: Component<{
  /** Provider IDs already in the catalog, which a custom provider must not replace. */
  existingIDs: () => ReadonlySet<string>
  onSaved?: (providerID: string) => void
}> = (props) => {
  const dialog = useDialog()
  const language = useLanguage()
  const sdk = useServerSDK()

  const [name, setName] = createSignal("")
  const [id, setId] = createSignal("")
  // The ID follows the name until the user edits it.
  const [idEdited, setIdEdited] = createSignal(false)
  const [baseURL, setBaseURL] = createSignal("")
  const [apiKey, setApiKey] = createSignal("")
  const [models, setModels] = createSignal("")
  const [submitted, setSubmitted] = createSignal(false)
  const [saving, setSaving] = createSignal(false)

  const idError = () => {
    if (!idPattern.test(id())) return language.t("dialog.provider.custom.id.invalid")
    if (props.existingIDs().has(id())) return language.t("dialog.provider.custom.id.taken")
  }

  const urlError = () => (/^https?:\/\/\S+$/i.test(baseURL().trim()) ? undefined : language.t("dialog.provider.custom.baseURL.invalid"))

  const valid = () => name().trim() !== "" && !idError() && !urlError()

  const submit = (event: SubmitEvent) => {
    event.preventDefault()
    setSubmitted(true)

    if (!valid() || saving()) return

    setSaving(true)

    const modelIDs = models()
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)

    void sdk.api.experimental.config
      .update({
        providers: {
          [id()]: {
            name: name().trim(),
            baseURL: baseURL().trim().replace(/\/+$/, ""),
            apiKey: apiKey().trim() || undefined,
            models: modelIDs,
            discover: modelIDs.length === 0,
          },
        },
      })
      .then(() => {
        showToast({
          variant: "success",
          icon: "circle-check",
          title: language.t("dialog.provider.custom.saved", { provider: name().trim() }),
        })
        dialog.close()
        props.onSaved?.(id())
      })
      .catch((error) => {
        setSaving(false)
        showToast({ title: language.t("common.requestFailed"), description: formatServerError(error, language.t) })
      })
  }

  return (
    <Dialog size="large" fit>
      <DialogHeader closeLabel={language.t("common.close")}>
        <DialogTitleGroup
          title={language.t("dialog.provider.custom.title")}
          description={language.t("dialog.provider.custom.description")}
        />
      </DialogHeader>
      <DialogBody class="px-4 pb-4">
        <form onSubmit={submit} class="flex w-full flex-col items-start gap-5">
          <Field invalid={submitted() && name().trim() === ""}>
            <Field.Label>{language.t("dialog.provider.custom.name")}</Field.Label>
            <TextInput
              class="!w-full"
              appearance="large"
              autocomplete="off"
              spellcheck={false}
              placeholder={language.t("dialog.provider.custom.name.placeholder")}
              value={name()}
              onInput={(event) => {
                setName(event.currentTarget.value)

                if (!idEdited()) setId(slug(event.currentTarget.value))
              }}
            />
          </Field>
          <Field invalid={submitted() && idError() !== undefined}>
            <Field.Label>{language.t("dialog.provider.custom.id")}</Field.Label>
            <Field.Prefix>{submitted() && idError() ? idError() : language.t("dialog.provider.custom.id.hint")}</Field.Prefix>
            <TextInput
              class="!w-full"
              appearance="large"
              autocomplete="off"
              spellcheck={false}
              value={id()}
              onInput={(event) => {
                setIdEdited(true)
                setId(event.currentTarget.value)
              }}
            />
          </Field>
          <Field invalid={submitted() && urlError() !== undefined}>
            <Field.Label>{language.t("dialog.provider.custom.baseURL")}</Field.Label>
            <Show when={submitted() && urlError()}>
              <Field.Prefix>{urlError()}</Field.Prefix>
            </Show>
            <TextInput
              class="!w-full"
              appearance="large"
              autocomplete="off"
              spellcheck={false}
              placeholder={language.t("dialog.provider.custom.baseURL.placeholder")}
              value={baseURL()}
              onInput={(event) => setBaseURL(event.currentTarget.value)}
            />
          </Field>
          <Field>
            <Field.Label>{language.t("dialog.provider.custom.apiKey")}</Field.Label>
            <Field.Prefix>{language.t("dialog.provider.custom.apiKey.hint")}</Field.Prefix>
            <TextInput
              class="!w-full"
              appearance="large"
              type="password"
              autocomplete="off"
              spellcheck={false}
              value={apiKey()}
              onInput={(event) => setApiKey(event.currentTarget.value)}
            />
          </Field>
          <Field>
            <Field.Label>{language.t("dialog.provider.custom.models")}</Field.Label>
            <Field.Prefix>{language.t("dialog.provider.custom.models.hint")}</Field.Prefix>
            <textarea
              class="min-h-20 w-full resize-y rounded-md border border-v2-border-border-base bg-transparent p-2 text-[13px]"
              spellcheck={false}
              placeholder={language.t("dialog.provider.custom.models.placeholder")}
              value={models()}
              onInput={(event) => setModels(event.currentTarget.value)}
            />
          </Field>
          <StepActions>
            <Button variant="ghost" onClick={() => dialog.close()}>
              {language.t("common.cancel")}
            </Button>
            <Button type="submit" variant="submit" disabled={saving()}>
              {language.t("common.save")}
            </Button>
          </StepActions>
        </form>
      </DialogBody>
    </Dialog>
  )
}
