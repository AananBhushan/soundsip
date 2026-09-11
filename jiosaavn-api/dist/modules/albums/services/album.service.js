import { GetAlbumByIdUseCase, GetAlbumByLinkUseCase } from '#modules/albums/use-cases';
export class AlbumService {
    getAlbumByIdUseCase;
    getAlbumByLinkUseCase;
    constructor() {
        this.getAlbumByIdUseCase = new GetAlbumByIdUseCase();
        this.getAlbumByLinkUseCase = new GetAlbumByLinkUseCase();
    }
    getAlbumById = (albumId) => {
        return this.getAlbumByIdUseCase.execute(albumId);
    };
    getAlbumByLink = (albumLink) => {
        return this.getAlbumByLinkUseCase.execute(albumLink);
    };
}
