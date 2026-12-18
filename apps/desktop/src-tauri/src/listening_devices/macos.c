#include <CoreAudio/CoreAudio.h>
#include <CoreFoundation/CoreFoundation.h>
#include <IOKit/pwr_mgt/IOPMLib.h>
#include <dispatch/dispatch.h>
#include <stdlib.h>

enum { Unknown, Headphones, Speakers, Other, Disconnected };
static const AudioObjectPropertyAddress output = {
    kAudioHardwarePropertyDefaultOutputDevice, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain
};
static const AudioObjectPropertyAddress source = {
    kAudioDevicePropertyDataSource, kAudioObjectPropertyScopeOutput, kAudioObjectPropertyElementMain
};
static AudioDeviceID current;
static void (*changed)(unsigned);
static AudioObjectPropertyListenerBlock source_listener;

static UInt32 number(AudioObjectID device, AudioObjectPropertySelector selector, AudioObjectPropertyScope scope) {
    AudioObjectPropertyAddress address = { selector, scope, kAudioObjectPropertyElementMain };
    UInt32 value = 0, size = sizeof(value);
    AudioObjectGetPropertyData(device, &address, 0, NULL, &size, &value);
    return value;
}

static unsigned route(AudioDeviceID device) {
    if (device == kAudioObjectUnknown) return Disconnected;
    UInt32 data_source = number(device, source.mSelector, source.mScope);
    if (data_source == 'hdpn' || data_source == 'hdph') return Headphones;
    if (data_source == 'ispk') return Speakers;
    AudioObjectPropertyAddress address = { kAudioDevicePropertyStreams, kAudioObjectPropertyScopeOutput, kAudioObjectPropertyElementMain };
    UInt32 size = 0;
    unsigned kind = Unknown;
    if (AudioObjectGetPropertyDataSize(device, &address, 0, NULL, &size) == noErr && size) {
        AudioStreamID *streams = malloc(size);
        if (streams && AudioObjectGetPropertyData(device, &address, 0, NULL, &size, streams) == noErr) {
            for (size_t i = 0; i < size / sizeof(*streams); i++) {
                UInt32 terminal = number(streams[i], kAudioStreamPropertyTerminalType, kAudioObjectPropertyScopeGlobal);
                if (terminal == kAudioStreamTerminalTypeHeadphones) { kind = Headphones; break; }
                if (terminal == kAudioStreamTerminalTypeSpeaker || terminal == kAudioStreamTerminalTypeReceiverSpeaker) kind = Speakers;
            }
        }
        free(streams);
    }
    if (kind != Unknown) return kind;
    UInt32 transport = number(device, kAudioDevicePropertyTransportType, kAudioObjectPropertyScopeGlobal);
    // Some wireless headphones expose a line stream without a terminal type.
    if (transport == kAudioDeviceTransportTypeBluetooth || transport == kAudioDeviceTransportTypeBluetoothLE) return Headphones;
    if (transport == kAudioDeviceTransportTypeBuiltIn || transport == kAudioDeviceTransportTypeHDMI || transport == kAudioDeviceTransportTypeDisplayPort) return Speakers;
    return transport ? Other : Unknown;
}

static int source_attached = 0;

static void default_changed(void) {
    AudioDeviceID next = number(kAudioObjectSystemObject, output.mSelector, output.mScope);
    if (current != next) {
        if (current && source_attached) {
            AudioObjectRemovePropertyListenerBlock(current, &source, dispatch_get_main_queue(), source_listener);
            source_attached = 0;
        }
        current = next;
        if (next && AudioObjectHasProperty(next, &source)) {
            if (AudioObjectAddPropertyListenerBlock(next, &source, dispatch_get_main_queue(), source_listener) == noErr)
                source_attached = 1;
        }
    }
    changed(route(next));
}

int listen_route_start(void (*callback)(unsigned)) {
    changed = callback;
    source_listener = ^(UInt32 count __attribute__((unused)), const AudioObjectPropertyAddress *addresses __attribute__((unused))) { changed(route(current)); };
    OSStatus status = AudioObjectAddPropertyListenerBlock(kAudioObjectSystemObject, &output, dispatch_get_main_queue(),
        ^(UInt32 count __attribute__((unused)), const AudioObjectPropertyAddress *addresses __attribute__((unused))) { default_changed(); });
    if (status == noErr) default_changed();
    return status;
}

unsigned listen_awake_create(void) {
    IOPMAssertionID assertion = kIOPMNullAssertionID;
    IOReturn status = IOPMAssertionCreateWithName(kIOPMAssertionTypePreventUserIdleSystemSleep, kIOPMAssertionLevelOn,
        CFSTR("oh-bilibili audio playback"), &assertion);
    return status == kIOReturnSuccess ? assertion : kIOPMNullAssertionID;
}

void listen_awake_release(unsigned assertion) {
    IOPMAssertionRelease(assertion);
}
