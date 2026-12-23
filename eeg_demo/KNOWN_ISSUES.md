# Known Issues

## Shared `backend/denoising/ica.py` can fit more components than numerical rank (issue #1)

- Tracked upstream: <https://github.com/solo0920/mia/issues/1>
- Found during the A0 audit of this demo: after average referencing, `C` channels have rank at most `C-1`. `backend/denoising/ica.py::fit_ica` floors near-zero covariance eigenvalues to `1e-12` and whitens them, so asking it for `C` components creates an arbitrary/numerically meaningless component.
- **Demo-only workaround (this phase):** `eeg_demo/preprocessing.py` computes the effective covariance rank (`relative eigenvalue tolerance 1e-9`) and passes `n_components=effective_rank` (15 for the 16-channel average-referenced montage). The shared module is **not modified** here.
- **Not fixed in this demo:** `backend/denoising/ica.py` itself and other callers (including Electron advanced analysis `run_ica_apply`) remain for the upstream issue.
