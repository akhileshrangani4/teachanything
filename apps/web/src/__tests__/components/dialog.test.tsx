import { describe, it, expect } from "@jest/globals";
import { render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import en from "../../../messages/en.json";
import { createI18n } from "@/i18n/create-i18n";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";

function renderDialog(className?: string) {
  render(
    <I18nextProvider i18n={createI18n("en", en)}>
      <Dialog open>
        <DialogContent className={className}>
          <DialogTitle>Title</DialogTitle>
          <DialogDescription>Description</DialogDescription>
        </DialogContent>
      </Dialog>
    </I18nextProvider>,
  );
  return screen.getByRole("dialog");
}

describe("DialogContent", () => {
  // A dialog taller than a phone screen used to push its footer (and the
  // submit button) off-screen with no way to scroll to it.
  it("caps its height to the viewport and scrolls its own content", () => {
    const dialog = renderDialog();
    expect(dialog.className).toContain("max-h-[calc(100dvh-2rem)]");
    expect(dialog.className).toContain("overflow-y-auto");
  });

  it("lets a dialog set its own max height instead", () => {
    const dialog = renderDialog("max-h-[80vh]");
    expect(dialog.className).toContain("max-h-[80vh]");
    expect(dialog.className).not.toContain("max-h-[calc(100dvh-2rem)]");
  });
});
