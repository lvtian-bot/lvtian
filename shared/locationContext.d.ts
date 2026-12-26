export interface LocationSample {
    capturedAt: number;
    latitude: number;
    longitude: number;
    accuracy: number | null;
    utcOffsetMinutes: number;
}

export interface LocationBatch {
    workspaceScope: string;
    samples: LocationSample[];
}
