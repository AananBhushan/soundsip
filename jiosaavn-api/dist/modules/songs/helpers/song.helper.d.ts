import type { SongAPIResponseModel, SongModel } from '#modules/songs/models';
import type { z } from 'zod';
export declare const createSongPayload: (song: z.infer<typeof SongAPIResponseModel>) => z.infer<typeof SongModel>;
