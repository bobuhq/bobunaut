import { useLanguage } from "../../core/language";
import type { Builder } from "../../core/models/Builder";
import { builderStore } from "../../store/builderStore";
import { useNameEditor } from "./useNameEditor";

export function NameEditor({ builder }: { builder: Builder }) {
  const { t } = useLanguage();
  const editor = useNameEditor(builder.id, builder, names => {
    const current = builderStore.getSnapshot();
    if (current.id === builder.id) builderStore.restore({ ...current, ...names });
  });

  return (
    <div className="passport-editor">
      {!editor.editing ? (
        <button type="button" onClick={editor.open}>{t("profile.editProfile")}</button>
      ) : (
        <form onSubmit={event => { event.preventDefault(); void editor.save(); }}>
          <label>{t("profile.firstName")}
            <input autoComplete="given-name" disabled={editor.saving} value={editor.first}
              onChange={event => editor.setFirst(event.target.value)} />
          </label>
          <label>{t("profile.lastName")}
            <input autoComplete="family-name" disabled={editor.saving} value={editor.last}
              onChange={event => editor.setLast(event.target.value)} />
          </label>
          {!editor.valid && <small>{t("profile.invalidName")}</small>}
          {editor.failed && <span role="alert">{t("common.error")}</span>}
          <button disabled={!editor.valid || editor.saving}>
            {t(editor.saving ? "common.loading" : "profile.saveChanges")}
          </button>
          <button type="button" disabled={editor.saving} onClick={editor.cancel}>
            {t("profile.cancelEdit")}
          </button>
        </form>
      )}
    </div>
  );
}
