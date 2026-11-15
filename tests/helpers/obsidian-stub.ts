/**
 * Runtime stand-in for `obsidian` in the test environment.
 *
 * The published package ships typings only, so any workspace-layer module that
 * imports a *value* (`TFile`, `Notice`) cannot even be loaded in Node. This stub
 * covers the handful of values the tested modules touch; everything else stays
 * type-only, which is erased at compile time and never reaches this file.
 *
 * It is deliberately tiny: a stub that grows into a fake Obsidian would let
 * tests pass against behaviour the real host does not have.
 */

export class TAbstractFile {
	path = '';
	name = '';
	parent: null = null;

	/** The host fills these in; tests set `path` directly. */
	constructor(path = '') {
		this.path = path;
		this.name = path.slice(path.lastIndexOf('/') + 1);
	}
}

export class TFile extends TAbstractFile {
	basename = '';
	extension = '';
	stat = { ctime: 0, mtime: 0, size: 0 };

	constructor(path = '') {
		super(path);
		const name = this.name;
		const dot = name.lastIndexOf('.');
		this.basename = dot > 0 ? name.slice(0, dot) : name;
		this.extension = dot > 0 ? name.slice(dot + 1) : '';
	}
}

export class TFolder extends TAbstractFile {
	children: TAbstractFile[] = [];
}
