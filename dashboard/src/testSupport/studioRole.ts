import { resetStudioStoreForTests, setStudios } from "../studioStore";
import type { StudioRole } from "../studiosApi";

/** Studio actif avec le rôle voulu : les droits de l'UI suivent le rôle de studio. */
export function useStudioRole(role: StudioRole): void {
  resetStudioStoreForTests();
  setStudios([{ id: "s1", name: "Studio", slug: "studio", plan: "Gratuit", status: "active", role }]);
}
