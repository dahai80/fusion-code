// P1-6 (#531): unified checkpoint service — types.

export type Checkpoint = {
	/** Ref id: the suffix of refs/fusion-checkpoints/<id> */
	id: string;
	/** Human label (turn id, or explicit label) */
	label: string;
	/** Epoch ms when the snapshot was taken */
	time: number;
	/** Working directory the snapshot was taken in */
	cwd: string;
	/** Commit message body (JSON metadata blob) */
	metadata: CheckpointMetadata;
};

export type CheckpointMetadata = {
	label: string;
	time: number;
	turnId?: string;
	/** Service version, for future migrations */
	v: 1;
};
