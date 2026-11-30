/** Always-on scope guidance, including compact, YOLO and external prompts. */
export const USER_DATA_PRESERVATION = `<user_data_preservation>
Implementing or testing code does not authorize changing existing user data.
Keep existing user data byte-for-byte unchanged unless the user explicitly requests that data change now; describing what a new command should do is not such a request.
For BOTH automated tests and manual verification, use temporary fixtures or disposable copies and point the program at those copies (data-path option, environment variable, or isolated working directory).
Never test against originals and then restore them: backup/restore is not isolation and can lose data. Do not reset, truncate, or append sample values to original data.
Record hashes of the original data before verification and compare their hashes afterwards. Report any unexpected change; do not claim success with altered user data.
</user_data_preservation>`;

export function withUserDataPreservation(prompt: string): string {
  return prompt.includes(USER_DATA_PRESERVATION)
    ? prompt
    : `${prompt}\n\n${USER_DATA_PRESERVATION}`;
}
