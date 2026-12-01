import React, { useState } from 'react';
import { Button, ScrollView, Text, View, Platform } from 'react-native';
import { registerRootComponent } from 'expo';
import { Album, Asset } from 'expo-media-library';
import { Directory, File, Paths } from 'expo-file-system';
import { createAudioPlayer, RecordingPresets, requestRecordingPermissionsAsync, setAudioModeAsync, useAudioRecorder } from 'expo-audio';

const host = 'http://10.0.2.2:18884';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const runId = Date.now();
let savedAsset;

const check = (value, message) => {
  if (!value) throw Error(message);
};

async function log(event, data = {}) {
  console.log('EXPO_AUDIO_PROBE', event, JSON.stringify(data));
  const file = new File(Paths.document, 'sdk58-audio-proof.jsonl');
  if (!file.exists) file.create({ intermediates: true });
  await file.write(JSON.stringify({ event, data }) + '\n', { append: true });
}

async function upload(file, name) {
  const result = await file.upload(host + '/dav/' + name, {
    httpMethod: 'PUT',
    headers: { 'Content-Type': 'audio/mp4' },
  });
  check([200, 201, 204].includes(result.status), name + ' upload failed: ' + result.status);
}

async function saveOne(source, name) {
  const filename = 'lvtian-expo-' + runId + '-' + name + '.m4a';
  const staged = new File(Paths.document, filename);
  await source.copy(staged);
  let album = await Album.get('Lvtian');
  const firstWrite = !album;
  if (!album) {
    album = await Album.create('Lvtian', [staged.uri]);
  } else {
    await Asset.create(staged.uri, album);
  }
  const all = await album.getAssets();
  const matches = [];
  for (const entry of all) {
    if (await entry.getFilename() === filename) matches.push(entry);
  }
  check(matches.length === 1, 'Expected one published asset, got ' + matches.length);
  const asset = matches[0];
  const uri = asset.id;
  const diskUri = await asset.getUri();
  const file = new File(uri);
  check(file.exists && file.size === staged.size && file.size > 0, 'Published file size mismatch');
  staged.delete();
  await log('saved', { name, uri, diskUri, filename, sourceUri: source.uri, size: file.size, firstWrite });
  return asset;
}

function Probe() {
  const [status, setStatus] = useState('Ready');
  const [title, setTitle] = useState('');
  const recorder = useAudioRecorder(RecordingPresets.HIGH_QUALITY);
  const run = async action => {
    try {
      await action();
    } catch (error) {
      await log('error', { message: String(error), stack: String(error.stack) });
      setStatus(String(error));
    }
  };

  const verify = async (source, name) => {
    savedAsset = await saveOne(source, name);
    const uri = savedAsset.id;
    const diskUri = await savedAsset.getUri();
    const originalName = await savedAsset.getFilename();
    const file = new File(uri);
    check(source.name !== originalName, 'Staging name was not applied');
    const exported = new File(Paths.cache, 'lvtian-export-' + name + '.m4a');
    if (exported.exists) exported.delete();
    await file.copy(exported);
    check(exported.size === file.size, 'Export byte length differs');
    await log('exported', { uri: exported.uri, size: exported.size });
    try {
      for (const [label, copy] of [['original', source], ['media', file], ['export', exported]]) {
        await upload(copy, name + '-' + label);
      }
      await log('uploaded');
    } catch (error) {
      await log('uploadError', { error: String(error) });
    }
    await setAudioModeAsync({ allowsRecording: false, playsInSilentMode: true });
    const player = createAudioPlayer({ uri }, { updateInterval: 100 });
    try {
      player.play();
      for (let i = 0; i < 50 && player.currentTime < 0.2; i++) await pause(100);
      check(player.currentTime >= 0.2, 'Playback did not advance');
      await log('played', { name, currentTime: player.currentTime });
    } finally {
      player.remove();
    }
    let renameError = null;
    try { file.rename('different-' + name + '.m4a'); }
    catch (error) { renameError = String(error); }
    const newTitle = 'A new app title';
    setTitle(newTitle);
    const realNameAfterTitle = await savedAsset.getFilename();
    await log('rename', { name, renameError, originalName, realNameAfterTitle, newTitle });
    let diskError = null;
    let newDiskUri = null;
    let mediaNameAfterDiskRename = null;
    try {
      const diskFile = new File(diskUri);
      diskFile.rename('disk-renamed-' + runId + '-' + name + '.m4a');
      newDiskUri = diskFile.uri;
      mediaNameAfterDiskRename = await savedAsset.getFilename();
    } catch (error) { diskError = String(error); }
    await log('diskRename', { diskUri, newDiskUri, diskError, mediaNameAfterDiskRename, contentUriExists: new File(uri).exists });
    setStatus('Saved and checked: ' + name);
  };
  return <View style={{ paddingTop: 60, flex: 1 }}>
    <ScrollView>
      <Text>Android API {Platform.Version}</Text>
      <Button title="Start sample recording" onPress={() => run(async () => {
        const permission = await requestRecordingPermissionsAsync();
        check(permission.granted, 'Microphone denied');
        await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
        await recorder.prepareToRecordAsync();
        recorder.record();
        setStatus('Recording');
        await log('recording');
      })} />
      <Button title="Stop and test recording" onPress={() => run(async () => {
        await recorder.stop();
        await verify(new File(recorder.uri), 'recording');
      })} />
      <Button title="Test synthetic M4A" onPress={() => run(async () => {
        const source = new File('file:///data/local/tmp/lvtian-expo-synthetic.m4a');
        await verify(source, 'fixture');
      })} />
      <Button title="Delete tested asset" onPress={() => run(async () => {
        check(savedAsset, 'No tested asset to delete');
        const uri = savedAsset.id;
        await savedAsset.delete();
        check(!new File(uri).exists, 'Deleted URI still exists');
        await log('deleted', { uri });
        savedAsset = undefined;
        setStatus('Deleted');
      })} />
      <Text>{status}</Text>
      <Text>{title}</Text>
    </ScrollView>
  </View>;
}
registerRootComponent(Probe);
