"""Compact EEGNet baseline (PyTorch)."""

from __future__ import annotations

import torch
import torch.nn as nn


class EEGNet(nn.Module):
    def __init__(
        self,
        *,
        n_classes: int = 2,
        channels: int,
        samples: int,
        F1: int = 8,
        D: int = 2,
        F2: int = 16,
        kernel_length: int = 64,
        dropout: float = 0.25,
    ) -> None:
        super().__init__()
        kernel_length = min(int(kernel_length), max(3, samples // 2))
        if kernel_length % 2 == 0:
            kernel_length -= 1
        if kernel_length < 3:
            kernel_length = 3
        self.block1 = nn.Sequential(
            nn.Conv2d(1, F1, (1, kernel_length), padding=(0, kernel_length // 2), bias=False),
            nn.BatchNorm2d(F1),
            nn.Conv2d(F1, F1 * D, (channels, 1), groups=F1, bias=False),
            nn.BatchNorm2d(F1 * D),
            nn.ELU(),
            nn.AvgPool2d((1, 4)),
            nn.Dropout(dropout),
        )
        self.block2 = nn.Sequential(
            nn.Conv2d(F1 * D, F1 * D, (1, 16), padding=(0, 8), groups=F1 * D, bias=False),
            nn.Conv2d(F1 * D, F2, (1, 1), bias=False),
            nn.BatchNorm2d(F2),
            nn.ELU(),
            nn.AvgPool2d((1, 8)),
            nn.Dropout(dropout),
        )
        pooled_samples = max(1, ((samples // 4) // 8))
        self.classifier = nn.Linear(F2 * pooled_samples, n_classes)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        x = self.block1(x)
        x = self.block2(x)
        x = x.flatten(start_dim=1)
        return self.classifier(x)


def build_eegnet(*, n_classes: int, channels: int, samples: int, config: dict | None = None) -> EEGNet:
    config = config or {}
    return EEGNet(
        n_classes=n_classes,
        channels=channels,
        samples=samples,
        F1=int(config.get("F1", 8)),
        D=int(config.get("D", 2)),
        F2=int(config.get("F2", 16)),
        kernel_length=int(config.get("kernel_length", 64)),
        dropout=float(config.get("dropout", 0.25)),
    )
