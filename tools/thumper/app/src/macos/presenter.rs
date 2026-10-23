//! Routes each view to macOS notifications or to the card panel.

use thumper_core::native::Surface;
use thumper_core::view::PanelViewModel;
use thumper_daemon::services::ToastPresenter;

use super::notifications::NativeNotifier;
use super::panel::PanelPresenter;

/// Shows cards as notifications while access allows them, else on the panel.
pub struct MacPresenter {
    native: NativeNotifier,
    panel: PanelPresenter,
}

impl MacPresenter {
    /// A presenter over `native` and `panel`.
    pub fn new(native: NativeNotifier, panel: PanelPresenter) -> Self {
        MacPresenter { native, panel }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Route {
    Native { panel: PanelViewModel },
    Cards,
}

fn route(model: &PanelViewModel) -> Route {
    match model.surface {
        Surface::Native => Route::Native { panel: without_cards(model) },
        Surface::Cards => Route::Cards,
    }
}

/// `model` with no cards and no finished row, so the panel hides.
#[must_use]
pub fn without_cards(model: &PanelViewModel) -> PanelViewModel {
    PanelViewModel { revision: model.revision, cards: Vec::new(), finished_row: Vec::new(), dnd: model.dnd, surface: model.surface }
}

impl ToastPresenter for MacPresenter {
    fn present(&self, view: &PanelViewModel) {
        match route(view) {
            Route::Native { panel } => {
                self.panel.present(&panel);
                self.native.present(view);
            }
            Route::Cards => {
                self.native.clear();
                self.panel.present(view);
            }
        }
    }

    fn repost(&self, view: &PanelViewModel) {
        match view.surface {
            Surface::Native => self.native.repost(view),
            Surface::Cards => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use thumper_core::view::{CardView, FinishedEntry};
    use thumper_core::wire::Kind;
    use thumper_core::{CardId, EpochMs};

    use super::*;

    fn card_id() -> CardId {
        CardId::parse("card-1").expect("a valid card id")
    }

    fn model(surface: Surface) -> PanelViewModel {
        let card = CardView { card_id: card_id(), kind: Kind::Attention, location: "work".to_string(), title: None, body: None, created_ms: EpochMs(0), note: None };
        let finished = FinishedEntry { card_id: card_id(), label: "2".to_string() };
        PanelViewModel { revision: 7, cards: vec![card], finished_row: vec![finished], dnd: false, surface }
    }

    #[test]
    fn the_panel_gets_an_empty_model_on_the_native_surface() {
        let empty = without_cards(&model(Surface::Native));
        assert_eq!(empty, PanelViewModel { revision: 7, cards: Vec::new(), finished_row: Vec::new(), dnd: false, surface: Surface::Native });
    }

    #[test]
    fn the_native_surface_empties_the_panel_and_the_cards_surface_keeps_it() {
        let native = model(Surface::Native);
        assert_eq!(route(&native), Route::Native { panel: without_cards(&native) });
        assert_eq!(route(&model(Surface::Cards)), Route::Cards);
    }
}
