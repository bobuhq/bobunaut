import { useRef, useState } from "react";
import { supabase } from "../../lib/supabase";
import { validName } from "./validName";

type Names = { firstName?: string | null; lastName?: string | null };

export function useNameEditor(id: string, names: Names, publish: (names: Required<Names> & { displayName: string }) => void) {
  const lock = useRef(false);
  const [editing, setEditing] = useState(false);
  const [first, setFirst] = useState("");
  const [last, setLast] = useState("");
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const valid = validName(first) && validName(last);

  function open() {
    setFirst(names.firstName ?? "");
    setLast(names.lastName ?? "");
    setFailed(false);
    setEditing(true);
  }

  async function save() {
    if (lock.current || !valid) return;
    lock.current = true;
    setSaving(true);
    setFailed(false);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session || session.user.id !== id) throw new Error();
      // Bind this submission to the checked session even during an account change.
      const { error } = await supabase.rpc("update_my_profile_name", {
        p_first_name: first, p_last_name: last,
      }).setHeader("Authorization", "Bearer " + session.access_token);
      if (error) throw error;
      if ((await supabase.auth.getSession()).data.session?.user.id !== id) return;
      publish({ firstName: first, lastName: last, displayName: first + " " + last });
      setEditing(false);
    } catch {
      setFailed(true);
    } finally {
      lock.current = false;
      setSaving(false);
    }
  }

  return { editing, open, first, setFirst, last, setLast, saving, failed, valid, save,
    cancel: () => { if (!lock.current) setEditing(false); } };
}
